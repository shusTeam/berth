#ifndef BERTH_STATUSITEM_DARWIN_H
#define BERTH_STATUSITEM_DARWIN_H

typedef struct {
	const char *id;
	const char *top;
	const char *bottom;
	int kind;          // 0 = logo, 1 = metric (top value + bottom micro-label), 2 = network (up/down dual row)
	int colorLevel;    // 0 = normal, 1 = ok, 2 = warn, 3 = danger, 4 = info, 5 = dim
	int dividerBefore; // 1 = draw subtle 1x14pt vertical divider before cell
	double width;      // fixed slot width in pt
} BerthStatusCell;

void berthStatusItemCreate(const void *markPNG, int markLength, const char **menuTitles, int menuCount);
void berthStatusItemRender(const BerthStatusCell *cells, int cellCount, int visible, int splitItems, int compact, const char *tooltip, const char *dragHint);
void berthStatusItemUpdateMenu(const char **menuTitles, int menuCount);
void berthSetWindowFrameImmediate(void *nsWindowPtr, double x, double y, double width, double height);
void berthActivateAppRegular(void);

// Implemented in Go.
extern void berthStatusItemClicked(double x, double y, double width, double height);
extern void berthStatusItemMenu(int index);

#endif
