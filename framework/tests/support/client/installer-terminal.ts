// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const installerTerminalDriver = String.raw`
import json, os, pty, select, sys, time
script, answers, timeout, *args = sys.argv[1:]
answers = json.loads(answers)
pid, terminal = pty.fork()
if pid == 0:
    os.execlp('sh', 'sh', '-c', 'file=$1; shift; cat "$file" | sh -s -- "$@"', 'sh', script, *args)
output = bytearray()
pending = b''
deadline = time.monotonic() + float(timeout)
while select.select([terminal], [], [], max(0, deadline - time.monotonic()))[0]:
    try:
        chunk = os.read(terminal, 4096)
    except OSError:
        break
    if not chunk:
        break
    output.extend(chunk)
    pending += chunk
    if answers and (pending.endswith(b'Cancel: ') or pending.endswith(b'New installation directory: ')):
        os.write(terminal, (answers.pop(0) + '\n').encode())
        pending = b''
os.close(terminal)
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(output)
if answers:
    sys.stderr.write('Installer exited before consuming the scripted directory input.\n')
    sys.exit(2)
sys.exit(os.waitstatus_to_exitcode(status))
`
