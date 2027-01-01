package guest

import (
	"os"
	"os/user"
	"strconv"
)

// Which of the image's accounts commands run as and files belong to.

// owner is who a file written for name ("" or "user": the login account; "root") belongs to: Kantel's image's user
// (1000), or in an injected image the account LoginUser resolves name to, as commands and SSH run as.
func (s *Server) owner(name string) (uid, gid int) {
	if name == "root" {
		return 0, 0
	}
	if !s.Injected {
		return 1000, 1000
	}
	u, err := LoginUser(name)
	if err != nil {
		return 0, 0
	}
	uid, _ = strconv.Atoi(u.Uid)
	gid, _ = strconv.Atoi(u.Gid)
	return uid, gid
}

// APIHome is where Kantel's API starts a command and the console's file browser: Kantel's image's user's home.
const APIHome = "/home/user"

// ensureAPIHome makes APIHome in an image that lacks it (a stock image, whose account is root), owned by the account
// commands run as, so the API's commands and files work there as they do on Kantel's image.
func ensureAPIHome() {
	if _, err := os.Stat(APIHome); err == nil {
		return
	}
	if err := os.MkdirAll(APIHome, 0o755); err != nil {
		return
	}
	if u, err := LoginUser(""); err == nil {
		uid, _ := strconv.Atoi(u.Uid)
		gid, _ := strconv.Atoi(u.Gid)
		_ = os.Chown(APIHome, uid, gid)
	}
}

// LoginUser is the account a command or SSH session runs as: name, or `user` when name is empty; and where an image
// has no `user` (a stock image), root.
func LoginUser(name string) (*user.User, error) {
	if name == "" {
		name = "user"
	}
	u, err := user.Lookup(name)
	if err != nil && (name == "user" || name == "root") {
		if root, rootErr := user.Lookup("root"); rootErr == nil {
			return root, nil
		}
		// An image with no /etc/passwd at all (a scratch image with a static binary or two).
		return &user.User{Uid: "0", Gid: "0", Username: "root", HomeDir: "/root"}, nil
	}
	return u, err
}
