/**
 * The VS Code side of Agent Hub for Roo Code: finds Roo's API and hands it to the bridge.
 * Settings: `agenthub.command` (the CLI, default: `agenthub` on PATH or in ~/.local/bin).
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { connectRoo, type RooApi } from "./bridge.js";

const ROO_IDS = ["RooVeterinaryInc.roo-cline"];
let disconnect: (() => Promise<void>) | undefined;

function command(): string {
  const configured = vscode.workspace.getConfiguration("agenthub").get<string>("command");
  if (configured) return configured;
  const candidates = [join(homedir(), ".local", "bin", "agenthub"), join(process.env.LOCALAPPDATA || homedir(), "Programs", "agenthub", "agenthub.exe")];
  return candidates.find((f) => existsSync(f)) ?? "agenthub";
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const out = vscode.window.createOutputChannel("Agent Hub");
  context.subscriptions.push(out);
  const roo = ROO_IDS.map((id) => vscode.extensions.getExtension(id)).find(Boolean);
  if (!roo) return out.appendLine("Roo Code isn't installed, so there's nothing to connect.");
  const api = (roo.isActive ? roo.exports : await roo.activate()) as RooApi | undefined;
  if (!api?.on || !api.sendMessage) return out.appendLine("Roo Code didn't share its API.");
  disconnect = connectRoo(api, {
    command: command(),
    cwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    log: (line) => out.appendLine(line),
  });
  out.appendLine("Connected to Roo Code: idle tasks wake for hub requests.");
}

export async function deactivate(): Promise<void> {
  await disconnect?.();
}
