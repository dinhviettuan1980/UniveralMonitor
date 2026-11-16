#!/bin/bash
# Stop everything run.sh started. Patterns are bracketed so they never match a shell quoting them.
for p in "caffeinate -is ./run[.]sh" "bash ./run[.]sh" "dh-p2p --rela[y]" "Python -u capture[.]py" "Python -u serve[.]py" "ssh -N .*-R 127[.]0[.]0[.]1:[0-9]*:127[.]0[.]0[.]1"; do
  pkill -f "$p"
done
