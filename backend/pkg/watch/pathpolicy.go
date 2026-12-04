package watch

import (
	"path/filepath"
	"strings"
)

// Credential directories and files that folder watches must never monitor or
// ingest. Comparisons are case-insensitive and slash-normalized so macOS and
// Windows behave identically to Linux.
var (
	secretWatchDirs = map[string]bool{
		".ssh": true, ".gnupg": true, ".aws": true, ".azure": true, ".kube": true,
		".password-store": true, "keychains": true,
	}
	secretWatchConfigParents = map[string]bool{
		".config": true, "roaming": true,
	}
	secretWatchConfigDirs = map[string]bool{
		"gcloud": true, "gh": true, "github cli": true,
	}
	secretWatchFiles = map[string]bool{
		".netrc": true, ".git-credentials": true, ".npmrc": true, ".pypirc": true,
		".pgpass": true, ".my.cnf": true, ".bash_history": true, ".zsh_history": true,
		".python_history": true, ".psql_history": true, ".mysql_history": true,
		"id_rsa": true, "id_dsa": true, "id_ecdsa": true, "id_ed25519": true,
	}
	secretWatchSystemFiles = map[string]bool{
		"/etc/passwd": true, "/etc/shadow": true, "/etc/master.passwd": true, "/etc/sudoers": true,
		"/private/etc/passwd": true, "/private/etc/shadow": true, "/private/etc/master.passwd": true, "/private/etc/sudoers": true,
	}
)

// isCredentialPath reports whether path names a credential file or directory
// (such as ~/.ssh, ~/.aws, .env, .env.*, shell histories, or /etc/shadow).
func isCredentialPath(path string) bool {
	norm := strings.ToLower(filepath.ToSlash(strings.TrimSpace(path)))
	if norm == "" {
		return false
	}
	if secretWatchSystemFiles[norm] {
		return true
	}
	parts := strings.Split(norm, "/")
	for i, part := range parts {
		if secretWatchDirs[part] {
			return true
		}
		if i+1 < len(parts) {
			next := parts[i+1]
			if (secretWatchConfigParents[part] && secretWatchConfigDirs[next]) ||
				(part == ".docker" && next == "config.json") ||
				(part == "system32" && next == "config") {
				return true
			}
		}
	}
	base := parts[len(parts)-1]
	return secretWatchFiles[base] || isSecretBasename(base)
}

// isSecretBasename matches credential filenames that are not a single exact
// path component: .env, .envrc, .env.*, and OpenSSH private keys with a
// backup or public suffix (id_rsa.bak, id_ed25519.pub).
func isSecretBasename(base string) bool {
	if base == ".env" || base == ".envrc" || strings.HasPrefix(base, ".env.") {
		return true
	}
	for _, name := range []string{"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"} {
		if base == name || strings.HasPrefix(base, name+".") {
			return true
		}
	}
	return false
}
