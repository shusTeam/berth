//go:build darwin

package supervisor

/*
#include <arpa/inet.h>
#include <libproc.h>
#include <netinet/in.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/socket.h>

typedef struct {
	int32_t pid;
	uint16_t lport;
	uint16_t rport;
	int32_t tcp_state;
	char lip[INET6_ADDRSTRLEN];
	char rip[INET6_ADDRSTRLEN];
} berth_tcp_conn;

static int collect_darwin_tcp_conns(berth_tcp_conn **out_list) {
	if (!out_list) return 0;
	*out_list = NULL;

	int bytes_needed = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
	if (bytes_needed <= 0) return 0;
	int pid_cap = (bytes_needed / (int)sizeof(pid_t)) + 64;
	pid_t *pids = (pid_t *)malloc((size_t)pid_cap * sizeof(pid_t));
	if (!pids) return 0;
	int pid_bytes = proc_listpids(PROC_ALL_PIDS, 0, pids, pid_cap * (int)sizeof(pid_t));
	int pid_count = pid_bytes > 0 ? pid_bytes / (int)sizeof(pid_t) : 0;

	int cap = 256;
	int count = 0;
	berth_tcp_conn *list = (berth_tcp_conn *)malloc((size_t)cap * sizeof(berth_tcp_conn));
	if (!list) {
		free(pids);
		return 0;
	}

	int fd_cap = 128;
	struct proc_fdinfo *fds = (struct proc_fdinfo *)malloc((size_t)fd_cap * sizeof(struct proc_fdinfo));
	if (!fds) {
		free(list);
		free(pids);
		return 0;
	}

	for (int i = 0; i < pid_count; i++) {
		pid_t pid = pids[i];
		if (pid <= 0) continue;
		int fd_bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
		if (fd_bytes <= 0) continue;
		int needed_fds = (fd_bytes / (int)sizeof(struct proc_fdinfo)) + 16;
		if (needed_fds > fd_cap) {
			struct proc_fdinfo *next_fds = (struct proc_fdinfo *)realloc(fds, (size_t)needed_fds * sizeof(struct proc_fdinfo));
			if (!next_fds) continue;
			fds = next_fds;
			fd_cap = needed_fds;
		}
		int got_bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, fd_cap * (int)sizeof(struct proc_fdinfo));
		if (got_bytes <= 0) continue;
		int n_fds = got_bytes / (int)sizeof(struct proc_fdinfo);

		for (int j = 0; j < n_fds; j++) {
			if (fds[j].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
			struct socket_fdinfo si;
			int si_bytes = proc_pidfdinfo(pid, fds[j].proc_fd, PROC_PIDFDSOCKETINFO, &si, (int)sizeof(si));
			if (si_bytes < (int)sizeof(si)) continue;
			if (si.psi.soi_kind != SOCKINFO_TCP) continue;
			int fam = si.psi.soi_family;
			if (fam != AF_INET && fam != AF_INET6) continue;

			if (count >= cap) {
				int next_cap = cap * 2;
				berth_tcp_conn *next_list = (berth_tcp_conn *)realloc(list, (size_t)next_cap * sizeof(berth_tcp_conn));
				if (!next_list) break;
				list = next_list;
				cap = next_cap;
			}

			berth_tcp_conn *c = &list[count++];
			memset(c, 0, sizeof(*c));
			c->pid = (int32_t)pid;
			c->tcp_state = si.psi.soi_proto.pri_tcp.tcpsi_state;
			struct in_sockinfo *ini = &si.psi.soi_proto.pri_tcp.tcpsi_ini;
			c->lport = ntohs((uint16_t)ini->insi_lport);
			c->rport = ntohs((uint16_t)ini->insi_fport);
			if (fam == AF_INET) {
				inet_ntop(AF_INET, &ini->insi_laddr.ina_46.i46a_addr4, c->lip, sizeof(c->lip));
				inet_ntop(AF_INET, &ini->insi_faddr.ina_46.i46a_addr4, c->rip, sizeof(c->rip));
			} else {
				inet_ntop(AF_INET6, &ini->insi_laddr.ina_6, c->lip, sizeof(c->lip));
				inet_ntop(AF_INET6, &ini->insi_faddr.ina_6, c->rip, sizeof(c->rip));
			}
		}
	}

	free(fds);
	free(pids);
	*out_list = list;
	return count;
}
*/
import "C"

import (
	"context"
	"syscall"
	"unsafe"

	gopsnet "github.com/shirou/gopsutil/v4/net"
)

func darwinTCPStateName(state int32) string {
	switch state {
	case C.TSI_S_CLOSED:
		return "CLOSE"
	case C.TSI_S_LISTEN:
		return "LISTEN"
	case C.TSI_S_SYN_SENT:
		return "SYN_SENT"
	case C.TSI_S_SYN_RECEIVED:
		return "SYN_RECV"
	case C.TSI_S_ESTABLISHED:
		return "ESTABLISHED"
	case C.TSI_S__CLOSE_WAIT:
		return "CLOSE_WAIT"
	case C.TSI_S_FIN_WAIT_1:
		return "FIN_WAIT1"
	case C.TSI_S_CLOSING:
		return "CLOSING"
	case C.TSI_S_LAST_ACK:
		return "LAST_ACK"
	case C.TSI_S_FIN_WAIT_2:
		return "FIN_WAIT2"
	case C.TSI_S_TIME_WAIT:
		return "TIME_WAIT"
	default:
		return "NONE"
	}
}

func platformTCPConns(ctx context.Context) ([]gopsnet.ConnectionStat, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var raw *C.berth_tcp_conn
	n := int(C.collect_darwin_tcp_conns(&raw))
	if raw != nil {
		defer C.free(unsafe.Pointer(raw))
	}
	if n <= 0 || raw == nil {
		return []gopsnet.ConnectionStat{}, nil
	}
	items := unsafe.Slice(raw, n)
	out := make([]gopsnet.ConnectionStat, 0, n)
	for i := 0; i < n; i++ {
		it := &items[i]
		out = append(out, gopsnet.ConnectionStat{
			Type:   syscall.SOCK_STREAM,
			Status: darwinTCPStateName(int32(it.tcp_state)),
			Pid:    int32(it.pid),
			Laddr: gopsnet.Addr{
				IP:   C.GoString(&it.lip[0]),
				Port: uint32(it.lport),
			},
			Raddr: gopsnet.Addr{
				IP:   C.GoString(&it.rip[0]),
				Port: uint32(it.rport),
			},
		})
	}
	return out, nil
}
