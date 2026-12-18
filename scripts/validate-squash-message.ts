// Match the repository's lowercase main commit policy before gh can normalize
// a title, append a body, or choose merge defaults. Check the exact JSON strings.
const { method, subject, body } = await Bun.stdin.json();
if (method !== "squash" || body !== "" || typeof subject !== "string"
  || !/^[a-z][a-z-]*(?: |$)/u.test(subject)
  || [...subject].length > 72
  || /(?: *\(#[0-9]+\)| #[0-9]+)$/u.test(subject)
  || /(^[\p{White_Space}\u001c-\u001f]|[\p{White_Space}\u001c-\u001f]$|\p{Cc})/u.test(subject)) {
  process.exitCode = 1;
}
