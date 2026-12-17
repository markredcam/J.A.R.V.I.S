#!/bin/sh
# Store your Twilio details in ~/.jarvis/config.json with owner-only permissions, so you can text JARVIS.
# Usage: twilio-setup.sh <account-sid> <auth-token> <jarvis-twilio-number> <your-mobile-number>
# Numbers in international form: +15550102030. JARVIS only answers and texts your mobile number.
[ $# -eq 4 ] || { echo "usage: twilio-setup.sh <account-sid> <auth-token> <jarvis-twilio-number> <your-mobile-number>" >&2; exit 2; }
mkdir -p "$HOME/.jarvis"
/usr/bin/python3 -I - "$HOME/.jarvis/config.json" "$@" <<'PY'
import json, os, re, sys
path, sid, token, number, mine = sys.argv[1:6]
norm = lambda n: re.sub(r"[\s().-]", "", n)
number, mine = norm(number), norm(mine)
if not re.fullmatch(r"AC[0-9a-fA-F]{32}", sid):
    sys.exit("The Account SID starts with AC and has 32 more letters and digits.")
for n in (number, mine):
    if not re.fullmatch(r"\+[1-9]\d{6,14}", n):
        sys.exit(f"{n} isn't in international form, like +15550102030.")
cfg = {}
if os.path.exists(path):
    with open(path) as f:
        try: cfg = json.load(f)
        except ValueError: cfg = {}
cfg.update(twilioAccountSid=sid, twilioAuthToken=token, twilioNumber=number, twilioMyNumber=mine)
with open(path, "w") as f:
    json.dump(cfg, f, indent=2, sort_keys=True)
os.chmod(path, 0o600)
print(f"saved: JARVIS's number {number}, answering only {mine}, in {path}")
PY
echo "Restart JARVIS (menu bar ◉ → Quit, then open JARVIS.app), then text your Twilio number."
