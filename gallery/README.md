# The project's plugin gallery

`index.json` lists plugins installation admins can install from **Administration › Plugins** (or `npm run cli -- plugin install <name>`). Each entry points to a zip in this folder, with its fingerprint; `src/` holds each plugin's files, so what is installed can be read here.

## Adding a plugin

1. Put its folder in `src/<name>`: `plugin.json`, its code, `sample-data.json`, a `README.md`.
2. Check it: `npm run cli -- plugin check gallery/src/<name>` (it draws every example, loads its server code and tries its formats).
3. Pack it into the gallery: `npm run cli -- plugin pack gallery/src/<name> --index gallery/index.json`. That writes `<name>-<version>.zip` here and adds or replaces its entry. The same files always make the same zip.
4. Open a pull request with the three: its folder, its zip and the index.

A new version is a new `version` in `plugin.json`, packed again; installations see it as an update. A plugin with server code (connectors, formats) says so in the gallery and runs only where `SERVER_PLUGINS` names it: reviewers read that code before it is listed.
