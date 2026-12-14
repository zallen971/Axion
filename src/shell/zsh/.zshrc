ZDOTDIR=$AXION_USER_ZDOTDIR
[[ -f $ZDOTDIR/.zshrc ]] && . $ZDOTDIR/.zshrc
__axion_precmd() {
  local s=$?
  printf '\e]133;D;%s\a\e]7;file://%s%s\a\e]133;A\a' $s $HOST $PWD
}
__axion_preexec() { printf '\e]133;C;%s\a' "${1%%$'\n'*}" }
autoload -Uz add-zsh-hook
add-zsh-hook precmd __axion_precmd
add-zsh-hook preexec __axion_preexec
unset AXION_ZDOTDIR AXION_USER_ZDOTDIR
