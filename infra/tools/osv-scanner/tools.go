//go:build tools

// Package tools locks the osv-scanner the executor image builds (M7e, TH11): go.sum pins every module.
package tools

import _ "github.com/google/osv-scanner/v2/cmd/osv-scanner"
