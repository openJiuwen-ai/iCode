// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, sep } from 'node:path'
import { promisify } from 'node:util'

const windowsSystemRoot = () => process.env.SystemRoot ?? 'C:\\Windows'

const directoryDialogBudgetMs = 100_000
export const cancelledDirectoryResult = 'CANCELLED'

const executeFile = promisify(execFile)

export const windowsDirectoryDialogSource = `
using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
internal static class DirectoryPicker {
  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr window, int command);
  [STAThread]
  private static int Main(string[] args) {
    try {
      if (args.Length != 2 || !Directory.Exists(args[0])) throw new ArgumentException("Invalid directory picker arguments");
      Application.EnableVisualStyles();
      using (Form owner = new Form())
      using (FolderBrowserDialog picker = new FolderBrowserDialog()) {
        owner.Text = "iCode Teams 目录选择器";
        owner.ShowInTaskbar = true;
        owner.FormBorderStyle = FormBorderStyle.None;
        owner.StartPosition = FormStartPosition.CenterScreen;
        owner.Size = new Size(1, 1);
        owner.TopMost = true;
        owner.Show();
        ShowWindow(owner.Handle, 5);
        owner.Activate();
        picker.Description = "选择 Agent 工作目录";
        picker.SelectedPath = args[0];
        DialogResult result = picker.ShowDialog(owner);
        string selected;
        if (result == DialogResult.OK) selected = picker.SelectedPath;
        else if (result == DialogResult.Cancel) selected = "${cancelledDirectoryResult}";
        else throw new InvalidOperationException("Unknown directory picker result");
        File.WriteAllText(args[1], selected, new UTF8Encoding(false));
      }
      return 0;
    } catch (Exception error) {
      Console.Error.WriteLine(error.ToString());
      return 1;
    }
  }
}`

export type WindowsDirectoryDialog = (cwd: string) => Promise<string>
type WindowsDirectoryExecute = (command: string, args: string[], options: { timeout: number; maxBuffer: number; windowsHide: boolean }) => Promise<unknown>

export async function runWindowsDirectoryDialog(cwd: string, execute: WindowsDirectoryExecute = executeFile, systemRoot = windowsSystemRoot()): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'icode-directory-picker-'))
  const source = join(directory, 'picker.cs'), picker = join(directory, 'picker.exe'), result = join(directory, 'result.txt')
  try {
    await writeFile(source, windowsDirectoryDialogSource, { mode: 0o600 })
    const compiler = join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
    await execute(compiler, ['/nologo', '/target:winexe', '/codepage:65001', '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', `/out:${picker}`, source],
      { timeout: 20_000, maxBuffer: 16 * 1024, windowsHide: true })
    await execute(picker, [cwd, result], { timeout: directoryDialogBudgetMs, maxBuffer: 16 * 1024, windowsHide: false })
      .catch(error => {
        if ((error as { killed?: unknown }).killed === true) throw new Error('目录选择对话框未在时限内完成（或不可见）；可直接填写绝对路径')
        throw error
      })
    return await readFile(result, 'utf8')
  } finally { await rm(directory, { recursive: true, force: true }) }
}

export async function chooseWindowsDirectory(cwd: string, runDialog: WindowsDirectoryDialog = runWindowsDirectoryDialog): Promise<{ cancelled: boolean; cwd?: string }> {
  if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('请选择有效的绝对工作目录')
  const output = await runDialog(cwd)
  const selected = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1)
  if (selected === cancelledDirectoryResult) return { cancelled: true }
  if (selected === undefined || output.trim().split(/\r?\n/).length !== 1) throw new Error('系统目录选择器未返回有效选择结果')
  if (!isAbsolute(selected) || !(await stat(selected)).isDirectory()) throw new Error('系统目录选择器未返回有效目录')
  return { cancelled: false, cwd: selected }
}

type DirectoryExecute = (command: string, args: string[]) => Promise<string>

async function findExecutable(names: string[], environment: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  for (const name of names) for (const directory of (environment.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name)
    try { await access(candidate, constants.X_OK); return candidate } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return undefined
}

export async function chooseLinuxDirectory(cwd: string, execute: DirectoryExecute = async (command, args) => (await executeFile(command, args, { timeout: 120_000, maxBuffer: 16 * 1024 })).stdout): Promise<{ cancelled: boolean; cwd?: string }> {
  if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('请选择有效的绝对工作目录')
  const zenity = await findExecutable(['zenity'])
  const kdialog = zenity ? undefined : await findExecutable(['kdialog'])
  if (!zenity && !kdialog) throw new Error('未找到目录选择器（zenity 或 kdialog）；可直接填写绝对路径')
  let selected: string
  try {
    selected = zenity
      ? await execute(zenity, ['--file-selection', '--directory', '--title=选择 Agent 工作目录', `--filename=${cwd}${sep}`])
      : await execute(kdialog!, ['--getexistingdirectory', cwd])
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return { cancelled: true }
    throw error
  }
  const value = selected.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1)
  if (value === undefined) return { cancelled: true }
  if (!isAbsolute(value) || !(await stat(value)).isDirectory()) throw new Error('系统目录选择器未返回有效目录')
  return { cancelled: false, cwd: value }
}
