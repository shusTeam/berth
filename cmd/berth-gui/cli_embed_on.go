//go:build windows && berth_embed_cli

package main

import _ "embed"

//go:embed assets/berth.com.gz
var embeddedCLIGzip []byte

//go:embed assets/berth.com.sha256
var embeddedCLISHA256 string
