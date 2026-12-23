// Everything interpolated into these scripts is generated locally. User paths
// are read as data, after the interactive shell has been replaced.
export const BLOCK = 256 * 1024;

export function bootstrap(tag: string, bytes: number) {
  // Keep line editing out of the data path. Never feed file bytes to sh -s.
  return `exec sh -c 'export LC_ALL=C; if ! command -v head >/dev/null || ! stty raw -echo; then printf "\\n${tag} ERR TOOLS\\n"; sleep 1; exit 1; fi; printf "\\n${tag} BOOT\\n"; script=$(head -c ${bytes}) || exit; [ "\${#script}" -eq ${bytes} ] || exit; exec sh -c "$script"'\r`;
}

export function program(tag: string, body: string) {
  return String.raw`
umask 077
exec 2>/dev/null
reply() { printf '\n${tag} %s\n' "$*"; }
hold() { IFS= read -r _; exit; }
fail() { reply ERR "$1"; hold; }
size() { n=$(wc -c < "$1") || fail IO; set -- $n; n=$1; }
digest() {
  if command -v sha256sum >/dev/null; then sha256sum
  elif command -v shasum >/dev/null; then shasum -a 256
  else return 1
  fi
}
hash() { h=$(digest < "$1") || fail IO; set -- $h; h=$1; }
command -v wc >/dev/null || fail TOOLS
command -v sha256sum >/dev/null || command -v shasum >/dev/null || fail TOOLS
reply READY
IFS= read -r file || exit
${body}
hold
`;
}

export const download = String.raw`
command -v base64 >/dev/null && command -v dd >/dev/null || fail TOOLS
[ -f "$file" ] && [ ! -L "$file" ] || fail SOURCE
size "$file"
reply SIZE "$n"
IFS= read -r action && [ "$action" = HASH ] || exit
hash "$file"
reply HASH "$h"
while IFS=' ' read -r action value; do
  case "$value" in ''|*[!0-9]*) fail REQUEST ;; esac
  case "$action" in
    PREFIX)
      [ "$value" -le "$n" ] || fail REQUEST
      h=$(head -c "$value" < "$file" | digest) || fail IO
      set -- $h
      reply HASH "$1" ;;
    GET)
      left=$((n - value * ${BLOCK}))
      [ "$left" -gt 0 ] || fail REQUEST
      if [ "$left" -lt ${BLOCK} ]; then
        dd if="$file" bs=${BLOCK} skip="$value" count=1 | head -c "$left" | base64 || fail IO
      else
        dd if="$file" bs=${BLOCK} skip="$value" count=1 | base64 || fail IO
      fi
      reply DATA ;;
    *) fail REQUEST ;;
  esac
done
`;

export function upload(bytes: number, digest: string, temp: string) {
  return `
command -v ln >/dev/null && command -v rm >/dev/null || fail TOOLS
if [ -e "$file" ] || [ -L "$file" ]; then
  [ -f "$file" ] && [ ! -L "$file" ] || fail DEST_EXISTS
  size "$file"
  [ "$n" = "${bytes}" ] || fail DEST_EXISTS
  hash "$file"
  [ "$h" = "${digest}" ] || fail DEST_EXISTS
  reply SAME
  hold
fi
part="\${file%/*}/${temp}"
if [ ! -e "$part" ]; then
  (set -C; : > "$part") || fail IO
fi
[ -f "$part" ] && [ ! -L "$part" ] || fail PARTIAL
size "$part"
[ "$n" -le ${bytes} ] || fail PARTIAL
hash "$part"
reply PART "$n" "$h"
while [ "$n" -lt ${bytes} ]; do
  count=$((${bytes} - n))
  if [ "$count" -gt ${BLOCK} ]; then count=${BLOCK}; fi
  head -c "$count" >> "$part" || fail IO
  n=$((n + count))
  reply ACK "$n"
done
IFS= read -r action && [ "$action" = COMMIT ] || exit
size "$part"
[ "$n" = "${bytes}" ] || fail IO
hash "$part"
[ "$h" = "${digest}" ] || fail CHECKSUM
[ ! -e "$file" ] && [ ! -L "$file" ] || fail DEST_EXISTS
ln "$part" "$file" || fail IO
rm -f "$part"
reply STORED "$h"
`;
}
