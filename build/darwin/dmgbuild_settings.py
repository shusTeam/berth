"""dmgbuild settings for Berth macOS installer DMG."""

import os

app_path = defines.get("app_path", "Berth.app")
icon_path = defines.get("icon_path", "")
background_path = defines.get("background_path", "")
app_name = os.path.basename(app_path) or "Berth.app"

format = "UDZO"
compression_level = 9

files = [app_path]
symlinks = {"Applications": "/Applications"}

if icon_path and os.path.isfile(icon_path):
    icon = icon_path

if background_path and os.path.isfile(background_path):
    background = background_path
    lookForHiDPI = True

show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
sidebar_width = 180

window_rect = ((200, 200), (600, 408))
default_view = "icon-view"
show_icon_preview = False

icon_size = 104
text_size = 13
grid_offset = (0, 0)
grid_spacing = 100
label_pos = "bottom"

icon_locations = {
    app_name: (165, 185),
    "Applications": (435, 185),
}
