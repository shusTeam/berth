#ifndef BERTH_STATUSITEM_DARWIN_H
#define BERTH_STATUSITEM_DARWIN_H

void berthStatusItemCreate(const void *markPNG, int markLength, const char **menuTitles, int menuCount);
void berthStatusItemUpdateMenu(const char **menuTitles, int menuCount);
void berthStatusItemUpdate(const char *primary, const char *secondary, int branded, double width, int visible,
	const int *warnPrimary, int warnPrimaryCount, const int *warnSecondary, int warnSecondaryCount, const char *tooltip, const char *dragHint);
double berthStatusTextWidth(const char *text);

// Implemented in Go.
extern void berthStatusItemClicked(double x, double y, double width, double height);
extern void berthStatusItemMenu(int index);

#endif
