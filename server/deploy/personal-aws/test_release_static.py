import ast
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import types
import unittest
import urllib.error


SOURCE = Path(__file__).with_name('release-static.py')


def load_functions():
    tree = ast.parse(SOURCE.read_text())
    names = {'manifest', 'pinned_manifest', 'health', 'digest', 'safe', 'dependency_inventory', 'dependency_digest'}
    definitions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
    namespace = {
        'Path': Path,
        'hashlib': hashlib,
        'stat': stat,
        're': __import__('re'),
        'json': json,
        'urllib': types.SimpleNamespace(error=urllib.error),
        'time': types.SimpleNamespace(sleep=lambda _seconds: None),
        'ORIGIN': 'https://account.emberstage.live',
    }
    exec(compile(ast.Module(body=definitions, type_ignores=[]), str(SOURCE), 'exec'), namespace)
    return namespace


class StaticReleaseTests(unittest.TestCase):
    def test_only_portal_javascript_and_styles_may_change(self):
        assignments = {node.targets[0].id: ast.literal_eval(node.value)
                       for node in ast.parse(SOURCE.read_text()).body
                       if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name)
                       and node.targets[0].id == 'ALLOWED'}
        self.assertEqual(assignments['ALLOWED'], {'server/public/app.js', 'server/public/app.css'})

    def test_manifest_matches_fresh_live_release_inventory(self):
        functions = load_functions()
        lines = '\n'.join(f'{index:064x}  file-{index}' for index in range(36)).encode()
        functions['SOURCE_MANIFEST_SHA256'] = hashlib.sha256(lines).hexdigest()
        self.assertEqual(len(functions['pinned_manifest'](lines)), 36)
        changed = lines.replace(b'file-0', b'file-x', 1)
        with self.assertRaises(AssertionError):
            functions['pinned_manifest'](changed)
        with self.assertRaises(AssertionError):
            functions['manifest']('\n'.join(f'{index:064x}  file-{index}' for index in range(35)).encode())

    def test_node_modules_copy_is_complete_owned_and_hash_identical(self):
        functions = load_functions()
        uid = os.geteuid()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            source, target = root / 'source', root / 'target'
            for release in (source, target):
                (release / 'server/node_modules/@aws-sdk/client-sesv2').mkdir(parents=True)
                (release / 'server/node_modules/@aws-sdk/client-sesv2/package.json').write_text('{"version":"3.1179.0"}')
                (release / 'server/node_modules/@aws-sdk/client-sesv2/index.js').write_text('export const send = true;')
                (release / 'server/package.json').parent.mkdir(parents=True, exist_ok=True)
                (release / 'server/package.json').write_text('{"dependencies":{"@aws-sdk/client-sesv2":"3.1179.0"}}')
                (release / 'server/package-lock.json').write_text('{"packages":{"node_modules/@aws-sdk/client-sesv2":{"version":"3.1179.0"}}}')
            shutil.rmtree(target / 'server/node_modules')
            expected = functions['dependency_inventory'](source, owner=uid)
            shutil.copytree(source / 'server/node_modules', target / 'server/node_modules', symlinks=False,
                            copy_function=shutil.copy2)
            self.assertEqual(functions['dependency_inventory'](target, owner=uid), expected)
            self.assertEqual(functions['dependency_digest'](expected),
                             functions['dependency_digest'](functions['dependency_inventory'](target, owner=uid)))
            (target / 'server/node_modules/@aws-sdk/client-sesv2/index.js').write_text('changed')
            self.assertNotEqual(functions['dependency_inventory'](target, owner=uid), expected)

    def test_node_modules_symlink_is_rejected(self):
        functions = load_functions()
        with tempfile.TemporaryDirectory() as temporary:
            release = Path(temporary).resolve()
            root = release / 'server/node_modules'
            (root / '@aws-sdk/client-sesv2').mkdir(parents=True)
            (release / 'server/package.json').write_text('{"dependencies":{"@aws-sdk/client-sesv2":"3.1179.0"}}')
            (release / 'server/package-lock.json').write_text('{"packages":{"node_modules/@aws-sdk/client-sesv2":{"version":"3.1179.0"}}}')
            (root / '@aws-sdk/client-sesv2/package.json').write_text('{"version":"3.1179.0"}')
            (root / 'escape').symlink_to(release)
            with self.assertRaises(AssertionError):
                functions['dependency_inventory'](release, owner=os.geteuid())

    def test_health_requires_email_confirmation_and_all_static_hashes(self):
        functions = load_functions()
        contents = {
            'server/public/app.html': b'html',
            'server/public/app.css': b'css',
            'server/public/app.js': b'js',
            'assets/brand/favicon.svg': b'favicon',
            'assets/brand/emberstage-logo.svg': b'logo',
            'assets/brand/emberstage-wordmark.svg': b'wordmark',
            'assets/css/emberstage_brand.css': b'brand',
        }
        expected = {name: hashlib.sha256(body).hexdigest() for name, body in contents.items()}
        auth = {
            'google': {'enabled': True}, 'facebook': {'enabled': True},
            'twitch': {'enabled': False}, 'auth0': {'enabled': False},
            'emailVerification': {'required': True, 'available': True},
        }
        billing = {'checkoutAvailable': False, 'mode': 'unconfigured'}

        def fetch(url):
            if url.endswith('/api/auth/config'):
                return 200, json.dumps(auth).encode()
            if url.endswith('/api/billing/plan'):
                return 200, json.dumps(billing).encode()
            route = url.removeprefix('https://account.emberstage.live')
            name = {
                '/app': 'server/public/app.html',
                '/app/app.css': 'server/public/app.css',
                '/app/app.js': 'server/public/app.js',
                '/assets/brand/favicon.svg': 'assets/brand/favicon.svg',
                '/assets/brand/emberstage-logo.svg': 'assets/brand/emberstage-logo.svg',
                '/assets/brand/emberstage-wordmark.svg': 'assets/brand/emberstage-wordmark.svg',
                '/assets/css/emberstage_brand.css': 'assets/css/emberstage_brand.css',
            }[route]
            return 200, contents[name]

        functions['fetch'] = fetch
        functions['command'] = lambda _args: None
        functions['health'](expected)

        for provider, enabled in [('google', False), ('facebook', False), ('twitch', True), ('auth0', True)]:
            previous = auth[provider]['enabled']
            auth[provider]['enabled'] = enabled
            with self.assertRaises(AssertionError):
                functions['health'](expected)
            auth[provider]['enabled'] = previous

        contents['assets/brand/emberstage-wordmark.svg'] = b'wrong wordmark'
        with self.assertRaises(AssertionError):
            functions['health'](expected)
        contents['assets/brand/emberstage-wordmark.svg'] = b'wordmark'

        del auth['emailVerification']
        with self.assertRaises(AssertionError):
            functions['health'](expected)

    def test_health_does_not_swallow_signal_containment(self):
        functions = load_functions()

        def fetch(_url):
            raise RuntimeError('SIGNAL_CONTAINMENT')

        functions['fetch'] = fetch
        with self.assertRaisesRegex(RuntimeError, 'SIGNAL_CONTAINMENT'):
            functions['health']({})


if __name__ == '__main__':
    unittest.main()
