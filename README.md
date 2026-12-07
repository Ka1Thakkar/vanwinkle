# vanwinkle

Upgrade-path testing for apps that ship a database to their users.

Like Rip Van Winkle, your users fall asleep on an old version and wake up years
later. vanwinkle checks that their data survives: every old release upgrading
straight to the current one, migrations interrupted partway, and older apps
opening databases a newer version already touched.

Status: early exploration.
