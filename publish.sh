#!/usr/bin/env bash
cd "$(dirname "$0")"
# Publishes every package whose version is not on npm yet, or only the named ones: ./publish.sh @slopq/web
# ./publish.sh --status lists each package's local version against the registry and publishes nothing.
set -eu
registry=${NPM_CONFIG_REGISTRY:-${npm_config_registry:-https://registry.npmjs.org}}
registry=${registry%/}
packages=$(npm pkg get name version private --workspaces --include-workspace-root=false --json)
if [ "${1:-}" = "--status" ]; then
    if [ "$#" -gt 1 ]; then
        echo "usage: ./publish.sh [--status | <package>...]" >&2
        exit 2
    fi
    PACKAGES="$packages" REGISTRY="$registry" node --input-type=module <<'JS'
const compare = (a, b) => {
    const [x, y] = [a, b].map((version) => version.split(".").map((part) => Number.parseInt(part, 10) || 0));
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3];
};
const { PACKAGES, REGISTRY } = process.env;
for (const { name, version, private: isPrivate } of Object.values(JSON.parse(PACKAGES))) {
    if (isPrivate) continue;
    const response = await fetch(`${REGISTRY}/${encodeURIComponent(name)}`);
    if (response.status === 404) {
        console.log(`${name}@${version}  unpublished (no package on npm)`);
        continue;
    }
    if (!response.ok) throw new Error(`Registry check failed for ${name}: HTTP ${response.status}`);
    const { versions, "dist-tags": tags } = await response.json();
    const latest = tags.latest;
    const state = versions[version]
        ? "published"
        : compare(version, latest) < 0
          ? `BEHIND npm (${latest} is out; bump past it)`
          : `unpublished (npm has ${latest})`;
    console.log(`${name}@${version}  ${state}`);
}
JS
    exit 0
fi
selected=$(PACKAGES="$packages" node --input-type=module - "$@" <<'JS'
const packages = Object.values(JSON.parse(process.env.PACKAGES)).filter(({ private: isPrivate }) => !isPrivate);
const args = process.argv.slice(2);
for (const arg of args) {
    if (arg.startsWith("-")) {
        console.error(`Unknown option: ${arg}`);
        process.exit(2);
    }
    if (!packages.some(({ name }) => name === arg)) {
        console.error(`Unknown package: ${arg}`);
        process.exit(2);
    }
}
for (const { name, version } of args.length ? args.map((arg) => packages.find(({ name }) => name === arg)) : packages) {
    console.log(`${name} ${name.split("/").at(-1)} ${version}`);
}
JS
)
unpublished=$(SELECTED="$selected" REGISTRY="$registry" node --input-type=module <<'JS'
const { SELECTED, REGISTRY } = process.env;
for (const line of SELECTED.split("\n").filter(Boolean)) {
    const [name, _dir, version] = line.split(" ");
    const response = await fetch(`${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, { method: "HEAD" });
    if (response.status === 404) console.log(line);
    else if (response.ok) console.error(`Skipping ${name}@${version}: already published`);
    else throw new Error(`Registry check failed for ${name}@${version}: HTTP ${response.status}`);
}
JS
)
if [ -z "$unpublished" ]; then
    echo 'All selected package versions are already published.'
    exit 0
fi
publish_args=()
if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]; then
    authrc=$(mktemp)
    trap 'rm -f "$authrc"' EXIT
    printf '%s\n' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' > "$authrc"
    npm whoami --userconfig "$authrc"
    publish_args=(--userconfig "$authrc")
fi
npm run build
while read -r name dir version; do
    [ -n "$name" ] || continue
    tag=()
    case $version in *-*) tag=(--tag next) ;; esac
    # The registry can answer 404 for a version for minutes after publishing it, so a repeat is a skip, not a failure.
    if ! output=$(npm publish "./dist/$dir" --access public "${tag[@]}" "${publish_args[@]}" </dev/null 2>&1); then
        case $output in
            *[Cc]annot\ publish\ over*) echo "Skipping $name@$version: already published" ;;
            *) printf '%s\n' "$output" >&2; exit 1 ;;
        esac
    else
        printf '%s\n' "$output"
    fi
done <<EOF
$unpublished
EOF
