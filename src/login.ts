import { spawn } from "node:child_process";

/** Command and arguments for the login-only terminal process. */
export type TerminalLoginOptions = {
  command: string;
  args: readonly string[];
};

/**
 * Runs the interactive login command with the current terminal attached.
 *
 * Terminal authentication is a separate process the client launches and waits
 * on: exit status zero is the only success signal ACP defines. Delegating to
 * the Pollinations CLI keeps the credentials file in one writer's hands.
 */
export function runTerminalLogin(options: TerminalLoginOptions): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(options.command, [...options.args], { stdio: "inherit" });

    child.once("error", (error) => {
      process.stderr.write(
        `Pollinations: could not start "${options.command}": ${error.message}\n`,
      );
      resolve(1);
    });
    child.once("close", (code) => resolve(code ?? 1));
  });
}
