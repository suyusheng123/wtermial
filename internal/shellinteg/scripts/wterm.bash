# WTerm shell integration for bash (Git Bash / MSYS2). Loaded via
# --init-file, so it sources the usual login files first.
if [ -z "$__wterm_loaded" ]; then
__wterm_loaded=1

[ -f /etc/profile ] && . /etc/profile
if [ -f ~/.bash_profile ]; then . ~/.bash_profile
elif [ -f ~/.bash_login ]; then . ~/.bash_login
elif [ -f ~/.profile ]; then . ~/.profile
elif [ -f ~/.bashrc ]; then . ~/.bashrc
fi

# Automated tests must not write into the user's history file.
if [ -n "$WTERM_NO_SHELL_HISTORY" ]; then HISTFILE=/dev/null; fi

__wterm_nonce="$WTERM_NONCE"
unset WTERM_NONCE
__wterm_last_hist=""

__wterm_esc() {
	local s="$1" out="" c i
	for ((i = 0; i < ${#s}; i++)); do
		c="${s:i:1}"
		case "$c" in
		\\) out+='\\' ;;
		\;) out+='\x3b' ;;
		$'\n') out+='\x0a' ;;
		$'\r') out+='\x0d' ;;
		$'\t') out+='\x09' ;;
		$'\e') out+='\x1b' ;;
		$'\a') out+='\x07' ;;
		*) out+="$c" ;;
		esac
	done
	printf '%s' "$out"
}

__wterm_hist() { HISTTIMEFORMAT= builtin history 1 2>/dev/null; }

__wterm_preexec() {
	local h c
	h="$(__wterm_hist)"
	c="${h#*[0-9] }"; c="${c#"${c%%[![:space:]]*}"}"
	printf '\e]633;E;%s;%s\a\e]133;C\a' "$(__wterm_esc "$c")" "$__wterm_nonce"
}

__wterm_prompt() {
	local ec=$? h cwd
	h="$(__wterm_hist)"
	if [ -n "$__wterm_last_hist" ]; then
		if [ "$h" != "$__wterm_last_hist" ]; then printf '\e]133;D;%s\a' "$ec"; else printf '\e]133;D\a'; fi
	fi
	__wterm_last_hist="${h:- }"
	cwd="$(pwd -W 2>/dev/null || pwd)"
	printf '\e]633;P;Cwd=%s;%s\a' "$(__wterm_esc "$cwd")" "$__wterm_nonce"
	return $ec
}

PROMPT_COMMAND="__wterm_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
PS1='\[\e]133;A\a\]'"$PS1"'\[\e]133;B\a\]'
PS0='$(__wterm_preexec)'
fi
