# Axion shell integration for zsh: run the user's own startup files, then add the hooks in .zshrc.
AXION_ZDOTDIR=$ZDOTDIR
ZDOTDIR=${AXION_USER_ZDOTDIR:-$HOME}
[[ -f $ZDOTDIR/.zshenv ]] && . $ZDOTDIR/.zshenv
AXION_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$AXION_ZDOTDIR
