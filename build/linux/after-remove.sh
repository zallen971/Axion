#!/bin/bash

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove x-terminal-emulator '/usr/bin/${executable}' || true
fi

# Delete the link to the binary
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/usr/bin/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi
