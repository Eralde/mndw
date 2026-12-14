module device-backup-page

go 1.26

require (
	github.com/netresearch/go-cron v0.19.0
	mndw.local/httpsocket v0.0.0
	mndw.local/rcisock v0.0.0
)

replace mndw.local/httpsocket => ../../../../packages/go-httpsocket

replace mndw.local/rcisock => ../../../../packages/go-rcisock
