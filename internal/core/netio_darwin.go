//go:build darwin

package core

/*
#include <net/if.h>
#include <net/route.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/sysctl.h>

static int darwin_net_io_totals(uint64_t *rx_out, uint64_t *tx_out) {
	if (!rx_out || !tx_out) return -1;
	*rx_out = 0;
	*tx_out = 0;

	int mib[6] = {CTL_NET, PF_ROUTE, 0, 0, NET_RT_IFLIST2, 0};
	size_t len = 0;
	if (sysctl(mib, 6, NULL, &len, NULL, 0) < 0 || len == 0) {
		return -1;
	}
	char *buf = (char *)malloc(len);
	if (!buf) return -1;
	if (sysctl(mib, 6, buf, &len, NULL, 0) < 0) {
		free(buf);
		return -1;
	}

	uint64_t rx = 0, tx = 0;
	char *lim = buf + len;
	for (char *next = buf; next < lim; ) {
		struct if_msghdr *ifm = (struct if_msghdr *)next;
		if (ifm->ifm_msglen == 0) break;
		next += ifm->ifm_msglen;
		if (ifm->ifm_type != RTM_IFINFO2) continue;
		struct if_msghdr2 *ifm2 = (struct if_msghdr2 *)ifm;
		if ((ifm2->ifm_flags & IFF_LOOPBACK) != 0) continue;
		if ((ifm2->ifm_flags & IFF_UP) == 0) continue;
		rx += ifm2->ifm_data.ifi_ibytes;
		tx += ifm2->ifm_data.ifi_obytes;
	}
	free(buf);
	*rx_out = rx;
	*tx_out = tx;
	return 0;
}
*/
import "C"

func readNetIOBytes() (rx uint64, tx uint64, ok bool) {
	var crx, ctx C.uint64_t
	if C.darwin_net_io_totals(&crx, &ctx) != 0 {
		return 0, 0, false
	}
	return uint64(crx), uint64(ctx), true
}
