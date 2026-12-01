#!/bin/sh
set -eu

mode=$1
accelerator=$2
if [ ! -f /run-disk/system.qcow2 ]; then
    if [ "$mode" = install ]; then
        qemu-img create -f qcow2 /run-disk/system.qcow2 80G
        cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd /run-disk/uefi.fd
        mkdir /run-disk/tpm
    else
        qemu-img create -f qcow2 -F qcow2 -b /base/system.qcow2 /run-disk/system.qcow2
        cp /base/uefi.fd /run-disk/uefi.fd
        cp -r /base/tpm /run-disk/tpm
    fi
fi

swtpm socket --tpm2 --tpmstate dir=/run-disk/tpm --ctrl type=unixio,path=/tmp/tpm.sock --daemon
set -- \
    -machine "q35,accel=$accelerator,smm=on" -cpu max -smp 4 -m 6144 \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd \
    -drive if=pflash,format=raw,unit=1,file=/run-disk/uefi.fd \
    -chardev socket,id=tpm,path=/tmp/tpm.sock -tpmdev emulator,id=tpm,chardev=tpm \
    -device tpm-tis,tpmdev=tpm \
    -device ich9-ahci,id=sata \
    -drive if=none,id=system,format=qcow2,file=/run-disk/system.qcow2 \
    -device ide-hd,drive=system,bus=sata.0,bootindex=1 \
    -vga std -usb -device usb-tablet -display none -vnc 0.0.0.0:0 \
    -qmp unix:/tmp/qmp.sock,server=on,wait=off \
    -serial file:/run-disk/guest-serial.log \
    -nic user,model=e1000e

if [ "$mode" = install ]; then
    set -- "$@" -drive if=none,id=installer,format=raw,media=cdrom,readonly=on,file=/installer.iso \
        -device ide-cd,drive=installer,bus=sata.1,bootindex=0
fi
if [ -f /media/berth.exe ] || [ -f /media/Autounattend.xml ]; then
    xorriso -as mkisofs -quiet -J -R -V BERTH_TEST -o /tmp/berth.iso /media
    set -- "$@" -drive if=none,id=media,format=raw,media=cdrom,readonly=on,file=/tmp/berth.iso \
        -device ide-cd,drive=media,bus=sata.2
fi
exec qemu-system-x86_64 "$@"
