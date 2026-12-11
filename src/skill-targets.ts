import { CliError, EXIT_USAGE } from './errors';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const shared = [
  'agents', 'codex', 'cursor', 'gemini', 'copilot', 'opencode', 'kimi', 'qwen',
  'cline', 'kiro', 'zed', 'junie', 'amp', 'droid', 'kilo', 'pi', 'openclaw', 'devin',
] as const;
const dedicated = {
  claude: '.claude',
  antigravity: '.gemini/config',
  'trae-cn': '.trae-cn',
  trae: '.trae',
  codebuddy: '.codebuddy',
  hermes: '.hermes',
  qoder: '.qoder',
  windsurf: '.codeium/windsurf',
};

export function skillTargetLabel(target: string) {
  if (target === 'all' || target === 'both') return ['Shared skills and Claude Code', '共享目录和 Claude Code'];
  if (target === 'claude') return ['Claude Code only', '仅 Claude Code'];
  return shared.some(name => name === target) ? ['Shared skills directory', '共享 Skill 目录'] : ['Dedicated skills directory', '专属 Skill 目录'];
}

export type SkillTarget = 'all' | 'both' | typeof shared[number] | keyof typeof dedicated;
export const skillTargetNames = ['all', 'both', ...shared, ...Object.keys(dedicated)];

export function isSkillTarget(name: string): name is SkillTarget {
  return skillTargetNames.includes(name);
}

// Resolve aliases once for discovery, status and installation. Adding a client
// never expands the default write set.
export function skillTargets(env = process.env) {
  const home = env.HOME || homedir();
  const common = join(home, '.agents', 'skills');
  return [
    ...shared.map(target => ({ target, path: common })),
    ...Object.entries(dedicated).map(([target, dir]) => ({
      target, path: resolve(target === 'claude' && env.CLAUDE_CONFIG_DIR || join(home, dir), 'skills'),
    })),
  ];
}

export function selectSkillRoots(target: string | undefined, dir: string | undefined, env = process.env) {
  if (dir !== undefined) {
    if (target !== undefined || !dir.trim()) throw new CliError('Use a nonempty --dir without --target.', EXIT_USAGE);
    return [{ target: 'custom', path: resolve(dir) }];
  }
  const rows = skillTargets(env);
  if (target === undefined || target === 'all' || target === 'both') {
    const defaults = rows.filter(row => row.target === 'codex' || row.target === 'claude');
    return defaults.filter((row, i) => defaults.findIndex(other => other.path === row.path) === i);
  }
  const selected = rows.find(row => row.target === target);
  if (!selected) throw new CliError('Unknown skill target. Run skills targets.', EXIT_USAGE);
  return [selected];
}
