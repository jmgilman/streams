# Set up v0.1.0 release publishing flow

**Goal:** Publish the plugin as Workstreams on npm and list it in the Paseo registry.

**Status:** 0.1.2 is on npm (PR #8 merged, per user). Not yet checked on npm or the registry listing in this thread. `package.json` still says 0.1.1. PR #7 (automatic notes keep earlier facts) is merged.

**Key facts**
- Plugin ID `workstreams`, npm package `paseo-plugin-workstreams`, repo `jmgilman/workstreams`.
- To release: merge the release-please PR. The tag triggers `release.yml`, which publishes to npm through trusted publishing.
- The registry checks npm for new versions twice a day and reviews them itself; no new submission is needed per release.
- Listing: https://paseo.sh/plugins/jmgilman/workstreams

**Decisions**
- Minimum Paseo version stays `>=0.21.5` until the user approves a change.

**Blockers:** None.
