# Set up v0.1.0 release publishing flow

**Goal:** Publish the plugin as Workstreams on npm and list it in the Paseo registry.

**Status:** 0.1.1 is the latest version on npm and in the registry listing. PR #7 (automatic notes keep earlier facts) is merged. Release PR #8 for 0.1.2 is open with CI and dry run green; do not merge it until the user approves.

**Key facts**
- Plugin ID `workstreams`, npm package `paseo-plugin-workstreams`, repo `jmgilman/workstreams`.
- To release: merge the release-please PR. The tag triggers `release.yml`, which publishes to npm through trusted publishing.
- The registry checks npm for new versions twice a day and reviews them itself; no new submission is needed per release.
- Listing: https://paseo.sh/plugins/jmgilman/workstreams

**Blockers:** None. 0.1.2 waits for the user's approval.
