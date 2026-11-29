import ast
import hashlib
import json
from pathlib import Path
import types
import unittest
import urllib.error


SOURCE = Path(__file__).with_name('release-static.py')


def load_functions():
    tree = ast.parse(SOURCE.read_text())
    names = {'manifest', 'health', 'digest'}
    definitions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
    namespace = {
        'Path': Path,
        'hashlib': hashlib,
        're': __import__('re'),
        'json': json,
        'urllib': types.SimpleNamespace(error=urllib.error),
        'time': types.SimpleNamespace(sleep=lambda _seconds: None),
        'ORIGIN': 'https://account.emberstage.live',
    }
    exec(compile(ast.Module(body=definitions, type_ignores=[]), str(SOURCE), 'exec'), namespace)
    return namespace


class StaticReleaseTests(unittest.TestCase):
    def test_manifest_matches_fresh_live_release_inventory(self):
        functions = load_functions()
        lines = '\n'.join(f'{index:064x}  file-{index}' for index in range(25)).encode()
        self.assertEqual(len(functions['manifest'](lines)), 25)
        with self.assertRaises(AssertionError):
            functions['manifest']('\n'.join(f'{index:064x}  file-{index}' for index in range(24)).encode())

    def test_health_requires_email_confirmation_and_all_static_hashes(self):
        functions = load_functions()
        contents = {
            'server/public/app.html': b'html',
            'server/public/app.css': b'css',
            'server/public/app.js': b'js',
            'assets/brand/favicon.svg': b'favicon',
            'assets/brand/emberstage-logo.svg': b'logo',
            'assets/css/emberstage_brand.css': b'brand',
        }
        expected = {name: hashlib.sha256(body).hexdigest() for name, body in contents.items()}
        auth = {
            'google': {'enabled': False}, 'auth0': {'enabled': False},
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
                '/assets/css/emberstage_brand.css': 'assets/css/emberstage_brand.css',
            }[route]
            return 200, contents[name]

        functions['fetch'] = fetch
        functions['command'] = lambda _args: None
        functions['health'](expected)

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
