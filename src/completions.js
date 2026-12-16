// Shell completion script generation for bash, zsh, and fish.

export const COMMANDS = [
  'snapshot',
  'diff',
  'check',
  'check-config',
  'snapshot-config',
  'accept',
  'policy',
  'render',
  'import-canary',
  'history',
  'watch',
  'keygen',
  'sign',
  'verify',
  'doctor',
  'completions',
  'help',
];

export const FLAGS = [
  '--help',
  '--out',
  '--from',
  '--baseline',
  '--current',
  '--format',
  '--fail-on',
  '--config',
  '--journal',
  '--no-journal',
  '--timeout',
  '--env',
  '--url',
  '--header',
  '--transport',
  '--from-config',
  '--baselines',
  '--discover',
  '--require-baseline',
  '--interval',
  '--once',
  '--webhook',
  '--no-notify',
  '--public-key',
  '--require-signature',
  '--sign-key',
  '--key',
  '--sig',
  '--out-dir',
  '--force',
  '--note',
  '--by',
  '--diff',
  '--limit',
];

export function completionsFor(shell) {
  const commands = COMMANDS.join(' ');
  const flags = FLAGS.join(' ');
  if (shell === 'bash') {
    return `# bash completion for tooldrift
_tooldrift() {
  local cur prev
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  local commands="${commands}"
  local flags="${flags}"
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
  else
    COMPREPLY=( $(compgen -W "$flags" -- "$cur") )
  fi
}
complete -F _tooldrift tooldrift
`;
  }
  if (shell === 'zsh') {
    return `#compdef tooldrift
# zsh completion for tooldrift
_tooldrift() {
  local -a commands flags
  commands=(${COMMANDS.map((c) => `'${c}'`).join(' ')})
  flags=(${FLAGS.map((f) => `'${f}'`).join(' ')})
  if (( CURRENT == 2 )); then
    _describe 'command' commands
  else
    _describe 'option' flags
  fi
}
compdef _tooldrift tooldrift
`;
  }
  if (shell === 'fish') {
    const lines = ['# fish completion for tooldrift'];
    for (const cmd of COMMANDS) {
      lines.push(`complete -c tooldrift -n '__fish_use_subcommand' -f -a ${cmd}`);
    }
    for (const flag of FLAGS) {
      lines.push(`complete -c tooldrift -l ${flag.replace(/^--/, '')}`);
    }
    return `${lines.join('\n')}\n`;
  }
  throw new Error(`unsupported shell "${shell}" (expected bash, zsh, or fish)`);
}
