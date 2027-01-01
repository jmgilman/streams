# Set up v0.1.0 release publishing flow

**Goal:** Publish the plugin as Workstreams v0.1.0 on npm and list it in the Paseo registry.

**Status:** v0.1.0 is live on npm. The registry submission is waiting for review.

**Key facts**
- Plugin ID `workstreams`, npm package `paseo-plugin-workstreams`, repo `jmgilman/workstreams`.
- To release: merge the release-please PR. The tag triggers `release.yml`, which publishes to npm through trusted publishing.
- Registry review: https://github.com/getpaseo/plugins/pull/8457

**Blockers:** None; waiting on the registry reviewer.
