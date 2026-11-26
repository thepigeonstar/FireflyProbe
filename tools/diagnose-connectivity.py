#!/usr/bin/env python3
"""Bounded connectivity checks. No application payloads or service changes."""
import datetime
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import threading
import time


def resolve(host, port, socktype):
    results = queue.Queue()

    def lookup():
        try:
            results.put((socket.getaddrinfo(host, port, type=socktype), None))
        except OSError as exc:
            results.put(([], str(exc)[:300]))

    threading.Thread(target=lookup, daemon=True).start()
    try:
        addresses, error = results.get(timeout=3)
    except queue.Empty:
        return [], 'DNS 解析超时（3 秒）'
    unique = []
    for family, kind, proto, _, address in addresses:
        if not any(item[3] == address for item in unique):
            unique.append((family, kind, proto, address))
    return unique[:4], error


def connect(address):
    family, kind, proto, endpoint = address
    started = time.monotonic()
    row = {'address': endpoint[0], 'port': endpoint[1]}
    try:
        with socket.socket(family, kind, proto) as stream:
            stream.settimeout(2)
            stream.connect(endpoint)
        row.update(ok=True, message='TCP 握手成功；未发送代理业务数据')
    except OSError as exc:
        row.update(ok=False, message=str(exc)[:300])
    row['ms'] = round((time.monotonic() - started) * 1000)
    return row


def command(args):
    try:
        process = subprocess.run(args, capture_output=True, text=True, timeout=3,
                                 encoding='utf-8', errors='replace')
        return {'code': process.returncode,
                'text': (process.stdout + process.stderr)[-12000:].strip()}
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {'code': -1, 'text': str(exc)[:300]}


def recent_errors(rule_id):
    path = '/var/log/firefly-forward/engine.log'
    try:
        with open(path, 'rb') as stream:
            stream.seek(0, os.SEEK_END)
            stream.seek(max(0, stream.tell() - 32768))
            lines = stream.read(32768).decode('utf-8', 'replace').splitlines()
    except OSError:
        return []
    rows = []
    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if record.get('level') not in ('warn', 'error', 'fatal'):
            continue
        service = str(record.get('service', ''))
        if service and not service.startswith('ff-' + rule_id + '-'):
            continue
        # Only approved log fields, no engine config, credentials or raw records.
        message = str(record.get('msg', ''))[:500]
        message = re.sub(r'(?i)(password|token|authorization|secret)\s*[:=]\s*\S+', r'\1=[隐藏]', message)
        rows.append({'time': str(record.get('time', ''))[:60], 'message': message})
    return rows[-12:]


def diagnose(rule, mode):
    tcp = rule['protocol'] in ('tcp', 'both')
    service = 'firefly-forward-engine' if mode == 'shared' else 'firefly-forward-' + rule['id']
    if shutil.which('systemctl') and os.path.isdir('/run/systemd/system'):
        state = command(['systemctl', 'is-active', service])
    elif shutil.which('rc-service'):
        state = command(['rc-service', service, 'status'])
    else:
        state = {'code': -1, 'text': '无法识别服务管理器'}
    listeners = command(['ss', '-lntup'])
    rows = [line[:600] for line in listeners['text'].splitlines()
            if re.search(r':' + str(rule['listen_port']) + r'(?:\s|$)', line)]
    bound = {kind: any(line.startswith(kind + ' ') for line in rows)
             for kind in ('tcp', 'udp') if rule['protocol'] in (kind, 'both')}
    local = []
    if tcp:
        for host, family in [('127.0.0.1', socket.AF_INET), ('::1', socket.AF_INET6)]:
            local.append(connect((family, socket.SOCK_STREAM, 0, (host, rule['listen_port']))))
    addresses, error = resolve(rule['target_host'], rule['target_port'],
                               socket.SOCK_STREAM if tcp else socket.SOCK_DGRAM)
    target = [connect(item) if tcp else {'address': item[3][0], 'port': item[3][1],
              'ok': None, 'message': 'UDP 无通用握手，仅完成地址解析，需客户端实际验证'} for item in addresses]
    return {'time': datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'service': {'name': service, 'ok': None if state['code'] == -1 else state['code'] == 0,
                        'message': state['text'][:500]},
            'listeners': {'available': listeners['code'] == 0, 'bound': bound, 'rows': rows[:10],
                          'message': '' if listeners['code'] == 0 else listeners['text'][:500]},
            'local': local, 'target': target, 'dns_error': error,
            'errors': recent_errors(rule['id'])}
