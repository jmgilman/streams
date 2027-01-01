# Set up v0.1.0 release publishing flow

**Goal:** Publish the plugin as Workstreams on npm and list it in the Paseo registry.

**Status:** Done. 0.1.1 is the latest version on npm. The registry listing shows 0.1.0 until the registry reviews 0.1.1.

**Key facts**
- Plugin ID `workstreams`, npm package `paseo-plugin-workstreams`, repo `jmgilman/workstreams`.
- To release: merge the release-please PR. The tag triggers `release.yml`, which publishes to npm through trusted publishing.
- The registry checks npm for new versions twice a day and reviews them itself; no new submission is needed per release.
- Listing: https://paseo.sh/plugins/jmgilman/workstreams

**Blockers:** None.
