// Guided setup.
//
// Creates or repairs one profile end to end: address, public key, masked secret
// key, verification, credential storage, activation, and the agent skill. It is
// terminal-only and never starts implicitly — if input or output is redirected
// it prints the equivalent non-interactive commands and changes nothing, so a
// script that pipes into the CLI can never be silently reconfigured.
import { assertProfileName, DEFAULT_HOST, normalizeHost, parseLanguage } from "../config";
import { CliError, EXIT_USAGE } from "../errors";
import { renderSuccess, writeOutput, writeWarnings } from "../output";
import {
  assertInteractive,
  promptLine,
  promptSecret,
} from "../prompt";
import { checkAuth, checkHealth } from "../verify";
import { saveProfileSecret, type CommandContext } from "./connection";
import { installSkills, parseSkillTarget, type InstallResult } from "./skills";

const DEFAULT_PROFILE = "default";

export async function init(context: CommandContext): Promise<void> {
  const suggested = context.profileFlag ?? context.config.currentProfile ?? DEFAULT_PROFILE;
  assertInteractive([
    `langfuse-cli profile add ${suggested} --host <url> --public-key <pk>`,
    `printf '%s' "$LANGFUSE_SECRET_KEY" | langfuse-cli auth login --profile ${suggested} --secret-key-stdin`,
    `langfuse-cli profile use ${suggested}`,
    "langfuse-cli skills install",
  ]);
  const names = context.config.names();
  if (names.length) process.stderr.write(`Saved profiles: ${names.join(", ")}\n`);
  const name = context.profileFlag ?? await promptLine("Profile name", suggested);
  const existing = context.config.profile(name);
  if (!existing) assertProfileName(name);
  const language = parseLanguage(await promptLine("Completion language / 补全语言 (en/zh)", context.config.language));
  let host = existing?.host ?? DEFAULT_HOST;
  let publicKey = existing?.publicKey ?? "";
  let secretKey = "";
  let edit = true;
  while (true) {
    let failure: string;
    try {
      if (edit) {
        host = await promptLine("Langfuse host", host);
        secretKey = "";
      }
      host = normalizeHost(host);
      const health = await checkHealth(host, context.timeoutMs);
      if (!health.ok) throw new Error(health.message);
      process.stderr.write(`  ${health.message}\n`);
      if (!secretKey) {
        publicKey = await promptLine("Public key", publicKey);
        secretKey = await promptSecret("Secret key");
        if (!publicKey || !secretKey) throw new Error("Both public and secret keys are required.");
      }
      const auth = await checkAuth(host, publicKey, secretKey, context.timeoutMs);
      if (!auth.ok) throw new Error(auth.message);
      process.stderr.write(`  ${auth.message}\n`);
      break;
    } catch (error) {
      if (error instanceof CliError && error.exitCode === EXIT_USAGE) throw error;
      failure = error instanceof Error ? error.message : "Connection verification failed";
    }
    process.stderr.write(failure + "\n");
    const action = await promptLine("Verification failed. Choose retry, edit or cancel", "edit");
    if (action === "cancel") throw new CliError("Setup cancelled", EXIT_USAGE);
    if (action !== "edit" && action !== "retry") throw new CliError("Expected retry, edit or cancel", EXIT_USAGE);
    edit = action === "edit";
  }
  const selection = await promptLine("Install the Langfuse Skill for all (shared and Claude), agents, codex, claude, another name from skills targets or skip", "all");
  const target = selection === "skip" ? undefined : parseSkillTarget(selection);
  if (existing) context.config.updateProfile(name, { host, publicKey });
  else context.config.addProfile(name, host, publicKey);
  context.config.useProfile(name);
  context.config.language = language;
  const backend = await saveProfileSecret(context, name, secretKey);

  const warnings: string[] = [];
  if (!backend.systemBacked) {
    warnings.push(
      `the secret key was saved to ${backend.description}`,
    );
  }

  let skills: InstallResult[] = [];
  if (target) {
    try { skills = await installSkills(target); }
    catch { warnings.push(`Profile saved. Retry Skill installation with langfuse-cli skills install --target ${target}`); }
  }

  if (context.outputMode === "table") {
    writeOutput(context.outFile,
      `\nProfile '${name}' is active. Try: langfuse-cli doctor\n`,
    );
    writeWarnings(warnings);
  } else {
    if (context.outputMode === "raw") writeWarnings(warnings);
    writeOutput(context.outFile,
      renderSuccess(
        context.outputMode,
        "init",
        {
          profile: name,
          host,
          store: backend.id,
          verified: true,
          skills,
        },
        { profile: name, host, warnings },
      ),
    );
  }
}
