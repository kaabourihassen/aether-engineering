//go:build tools

// Package tools locks the gitleaks the executor image builds (M7e, TH11): go.sum pins every module.
package tools

import _ "github.com/zricethezav/gitleaks/v8"
