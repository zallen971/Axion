# Axion shell integration for bash. Loaded with --init-file, so it runs the usual startup files itself.
if [ -n "$AXION_LOGIN" ]; then
  [ -r /etc/profile ] && . /etc/profile
  for __axion_f in ~/.bash_profile ~/.bash_login ~/.profile; do
    if [ -r "$__axion_f" ]; then . "$__axion_f"; break; fi
  done
  unset __axion_f
else
  [ -r /etc/bash.bashrc ] && . /etc/bash.bashrc
  [ -r ~/.bashrc ] && . ~/.bashrc
fi
unset AXION_LOGIN

# Marks each prompt, each command start and each exit status so Axion can track commands and folders.
__axion_precmd() {
  local s=$?
  printf '\e]133;D;%s\a\e]7;file://%s%s\a\e]133;A\a' "$s" "$HOSTNAME" "$PWD"
  return $s
}
__axion_preexec() {
  local c
  c=$(HISTTIMEFORMAT= builtin history 1)
  c=${c#*[0-9][* ] }
  printf '\e]133;C;%s\a' "${c%%$'\n'*}"
}
PROMPT_COMMAND="__axion_precmd${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
PS0='$(__axion_preexec)'"${PS0-}"
