FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils ovmf swtpm socat xorriso && rm -rf /var/lib/apt/lists/*

COPY boot.sh /usr/local/bin/berth-vm
ENTRYPOINT ["/bin/sh", "/usr/local/bin/berth-vm"]
