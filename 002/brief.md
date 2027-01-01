# Set up v0.1.0 release publishing flow

**Goal:** Publish the plugin as Workstreams on npm and list it in the Paseo registry.

**Status:** 0.1.2 is the latest version on npm and runs in the user's local Paseo. It makes automatic notes keep earlier facts (PR #7). The registry listing was last seen at 0.1.1 and should pick up 0.1.2 by itself.

**Key facts**
- Plugin ID `workstreams`, npm package `paseo-plugin-workstreams`, repo `jmgilman/workstreams`.
- To release: merge the release-please PR, after the user approves. The tag triggers `release.yml`, which publishes to npm through trusted publishing.
- The registry checks npm for new versions twice a day and reviews them itself; no new submission is needed per release.
- Listing: https://paseo.sh/plugins/jmgilman/workstreams

**Blockers:** None.
