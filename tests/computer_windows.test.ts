import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { WindowsDriver } from '@main/computer/windowsDriver'

// A non-activating, off-screen test window. Never act on a window found by title alone.
const fixture = `
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;
public class ComputerTestWindow : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    public ComputerTestWindow() {
        Text = Environment.GetEnvironmentVariable("GDA_NATIVE_TEST");
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(-6000, -6000);
        ClientSize = new Size(320, 160);
        var box = new TextBox { Dock = DockStyle.Top };
        var button = new Button { Text = "Click", Dock = DockStyle.Bottom, Height = 54 };
        Controls.Add(box);
        Controls.Add(button);
        button.Click += delegate { Console.WriteLine("clicked:" + box.Text); };
        Shown += delegate { Console.WriteLine("ready"); };
        var timer = new Timer { Interval = 40000 };
        timer.Tick += delegate { Close(); };
        timer.Start();
    }
}
'@
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[System.Windows.Forms.Application]::Run((New-Object ComputerTestWindow))
`

it.skipIf(process.platform !== 'win32')('captures, types Unicode and clicks only the isolated WinForms fixture', async () => {
  const title = 'GDA-' + randomUUID()
  const driver = new WindowsDriver()
  const child = spawn(join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Sta', '-EncodedCommand', Buffer.from(fixture, 'utf16le').toString('base64')],
    { windowsHide: true, env: { ...process.env, GDA_NATIVE_TEST: title,
      PSModulePath: join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') } })
  let log = ''
  child.stdout.setEncoding('utf8').on('data', (s) => { log += s })
  child.stderr.setEncoding('utf8').on('data', (s) => { log += s })
  const signal = AbortSignal.timeout(35000)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WinForms startup timed out: ' + log)), 10000)
      child.on('error', reject)
      child.on('exit', () => { clearTimeout(timer); reject(new Error('Fixture quit: ' + log)) })
      child.stdout.on('data', () => { if (log.includes('ready')) { clearTimeout(timer); resolve() } })
    })
    const target = (await driver.list()).find((w) => w.title === title && w.id.split(':')[1] === String(child.pid))
    if (!target) throw new Error('Isolated test window not found')
    const frame = await driver.run(target.id, { action: 'snapshot' }, signal)
    expect(frame.png.startsWith('iVBORw0KGgo')).toBe(true)
    const size = { width: frame.clientWidth, height: frame.clientHeight }
    await expect(driver.run(target.id, { ...size, action: 'click', x: size.width, y: 4 }, signal))
      .rejects.toThrow(/Outside selected window/)
    await expect(driver.run(target.id, { ...size, action: 'click', x: 40, y: size.height - 18 },
      AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    await expect(driver.run(target.id, { ...size, action: 'click', x: 5, y: 4, width: size.width + 1 }, signal))
      .rejects.toThrow(/resized/)
    await expect(driver.run(target.id + '-stale', { action: 'snapshot' }, signal)).rejects.toThrow(/unavailable/)
    const typed = await driver.run(target.id, { ...size, action: 'type', x: 10, y: 8, text: 'GDA测试' }, signal)
    expect(typed.png !== frame.png).toBe(true)
    await driver.run(target.id, { ...size, action: 'click', x: 40, y: size.height - 18 }, signal)
    expect(log.match(/clicked:.*$/gm)).toEqual(['clicked:GDA测试'])
  } finally {
    child.kill()
    await driver.dispose()
  }
  await expect(driver.list()).rejects.toMatchObject({ name: 'AbortError' })
}, 45000)
