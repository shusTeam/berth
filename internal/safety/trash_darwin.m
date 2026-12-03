//go:build darwin

#import <Foundation/Foundation.h>
#include <stdlib.h>
#include <string.h>
#include "trash_darwin.h"

int berthMoveToTrash(const char *path, char **errOut) {
	@autoreleasepool {
		if (path == NULL || path[0] == '\0') {
			if (errOut != NULL) {
				*errOut = strdup("empty path");
			}
			return -1;
		}
		NSString *nsPath = [[NSFileManager defaultManager] stringWithFileSystemRepresentation:path length:strlen(path)];
		if (nsPath == nil) {
			if (errOut != NULL) {
				*errOut = strdup("invalid file system path");
			}
			return -1;
		}
		NSURL *targetURL = [NSURL fileURLWithPath:nsPath];
		NSError *nsErr = nil;
		BOOL ok = [[NSFileManager defaultManager] trashItemAtURL:targetURL resultingItemURL:nil error:&nsErr];
		if (!ok) {
			if (errOut != NULL) {
				const char *msg = nsErr != nil ? [[nsErr localizedDescription] UTF8String] : "trashItemAtURL failed";
				*errOut = msg != NULL ? strdup(msg) : strdup("trashItemAtURL failed");
			}
			return -1;
		}
		return 0;
	}
}
