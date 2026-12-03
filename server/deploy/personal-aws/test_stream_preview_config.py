"""Static safety contracts; not proof of Linux nginx/systemd acceptance."""
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parent


class PreviewConfigTests(unittest.TestCase):
    def test_tls_entry_does_not_move_https_or_expose_plain_rtmp(self):
        conf = (ROOT / 'rtmps-ingest.conf').read_text()
        directives = re.sub(r'#[^\n]*', '', conf)
        self.assertEqual(re.findall(r'\blisten\s+([^;]+);', directives), ['8443 ssl'])
        self.assertIn('proxy_pass 127.0.0.1:1935;', directives)
        self.assertIn('proxy_bind 127.0.0.2;', directives)
        self.assertNotIn('transparent', directives)
        self.assertIn('ssl_protocols TLSv1.2 TLSv1.3;', directives)
        self.assertNotIn('TLSv1;', directives)
        self.assertIn('ssl_handshake_timeout 10s;', directives)
        self.assertIn('limit_conn encoder_connections 4;', directives)
        self.assertIn('access_log off;', directives)
        self.assertNotIn('hls', directives)

    def test_spool_is_private_kernel_bounded_and_not_on_data_disk(self):
        conf = (ROOT / 'preview.conf').read_text()
        self.assertIn('LimitCORE=0', conf)
        self.assertIn('TemporaryFileSystem=/run/emberstage-preview:', conf)
        for setting in ('size=64M', 'mode=0700', 'uid=999', 'gid=988', 'nosuid', 'nodev', 'noexec'):
            self.assertIn(setting, conf)
        self.assertNotIn('/var/lib/emberstage', conf)
        self.assertNotIn('MemoryMax=', conf)
        self.assertNotIn('TasksMax=', conf)

    def test_local_preview_does_not_allow_forwarded_tls_client_play(self):
        conf = (ROOT / 'nginx.conf').read_text()
        self.assertIn('listen 127.0.0.1:1935;', conf)
        self.assertEqual(re.findall(r'\ballow\s+play\s+([^;]+);', conf), ['127.0.0.1'])
        self.assertIn('deny play all;', conf)
        self.assertIn('record off;', conf)
        self.assertNotIn('rtmps-ingest.conf', conf)


if __name__ == '__main__':
    unittest.main()
