import importlib.util
import pathlib
import socket
import threading
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('diag', pathlib.Path(__file__).parents[1] / 'tools/diagnose-connectivity.py')
diag = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diag)


class ConnectivityTests(unittest.TestCase):
    def test_actual_tcp_handshake_sends_no_payload(self):
        with socket.socket() as server:
            server.bind(('127.0.0.1', 0))
            server.listen()
            received = []

            def accept():
                with server.accept()[0] as connection:
                    connection.settimeout(3)
                    received.append(connection.recv(10))

            worker = threading.Thread(target=accept)
            worker.start()
            result = diag.connect((socket.AF_INET, socket.SOCK_STREAM, 0, server.getsockname()))
            worker.join(4)
            self.assertFalse(worker.is_alive())
            self.assertTrue(result['ok'])
            self.assertEqual(received, [b''])

    def test_resolve_dedup_and_refusal(self):
        address = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 1))
        with patch.object(diag.socket, 'getaddrinfo', return_value=[address] * 8):
            results, error = diag.resolve('test.invalid', 1, socket.SOCK_STREAM)
        self.assertIsNone(error)
        self.assertEqual(len(results), 1)
        with patch.object(diag.socket, 'getaddrinfo', side_effect=socket.gaierror('DNS failed')):
            self.assertIn('DNS failed', diag.resolve('test.invalid', 1, socket.SOCK_STREAM)[1])

    def test_service_running_does_not_hide_target_failure_or_missing_listener(self):
        rule = dict(id='a' * 36, protocol='tcp', listen_port=1443, target_host='192.0.2.1', target_port=443)
        with patch.object(diag, 'command', side_effect=lambda args: {'code': 0, 'text': 'active' if args[0] != 'ss' else 'tcp LISTEN 0 10 *:11443 *:*'}), patch.object(diag.shutil, 'which', return_value=True), patch.object(diag.os.path, 'isdir', return_value=True), patch.object(diag, 'connect', return_value={'ok': False, 'message': 'refused'}), patch.object(diag, 'resolve', return_value=([(socket.AF_INET, socket.SOCK_STREAM, 0, ('192.0.2.1', 443))], None)), patch.object(diag, 'recent_errors', return_value=[]):
            result = diag.diagnose(rule, 'shared')
        self.assertTrue(result['service']['ok'])
        self.assertFalse(result['listeners']['bound']['tcp'])
        self.assertFalse(result['target'][0]['ok'])

    def test_udp_never_claims_success_or_opens_tcp_connections(self):
        rule = dict(id='a' * 36, protocol='udp', listen_port=1443, target_host='192.0.2.1', target_port=443)
        with patch.object(diag, 'command', return_value={'code': 0, 'text': 'udp UNCONN 0 0 *:1443 *:*'}), patch.object(diag.shutil, 'which', return_value=True), patch.object(diag.os.path, 'isdir', return_value=True), patch.object(diag, 'connect') as connect, patch.object(diag, 'resolve', return_value=([(socket.AF_INET, socket.SOCK_DGRAM, 0, ('192.0.2.1', 443))], None)), patch.object(diag, 'recent_errors', return_value=[]):
            result = diag.diagnose(rule, 'shared')
        connect.assert_not_called()
        self.assertTrue(result['listeners']['bound']['udp'])
        self.assertIsNone(result['target'][0]['ok'])


if __name__ == '__main__':
    unittest.main()
