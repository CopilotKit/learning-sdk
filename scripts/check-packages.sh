#!/usr/bin/env bash
# Packs every package as it would be published, installs the tarballs in a clean consumer
# project and runs the examples against them. Then does the same for the Python wheel.
set -euo pipefail

project=$(cd -- "$(dirname -- "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/consumer" "$work/artifacts"
cd "$project"
pnpm -r build >/dev/null
for package in core atif browser server learning-sdk react vue angular ag-ui; do
  (cd "packages/$package" && pnpm pack --pack-destination "$work/artifacts" >/dev/null)
done
uv build python --out-dir "$work/artifacts"

cd "$work/consumer"
printf '%s\n' '{"name":"learning-consumer","private":true,"type":"module"}' > package.json
npm install --ignore-scripts --no-audit --no-fund "$work"/artifacts/*.tgz \
  @ag-ui/client@1.0.5 react@19.3.1 react-dom@19.3.1 vue@3.5.47 \
  @angular/core@22.3.2 @angular/platform-browser@22.3.2 @angular/compiler@22.3.2
cp "$project/scripts/consumer.ts" "$project/scripts/browser-consumer.ts" "$project/scripts/ag-ui-consumer.ts" .
"$project/node_modules/.bin/tsc" --strict --skipLibCheck --target es2022 --module nodenext \
  --typeRoots "$project/node_modules/@types" consumer.ts ag-ui-consumer.ts
node ag-ui-consumer.js
cp "$project/packages/ag-ui/tests/restart.test.mjs" .
node --test restart.test.mjs
node consumer.js
cp "$project/scripts/root-consumer.cjs" .
cp "$project/tests/frameworks/"{react,vue,angular}.ts .
# Resolve the framework and SDK imports from the installed tarballs.
"$project/node_modules/.bin/esbuild" react.ts vue.ts angular.ts --bundle --platform=browser \
  --format=esm --tsconfig-raw='{"compilerOptions":{"experimentalDecorators":true}}' --outdir=framework-build
node root-consumer.cjs
"$project/node_modules/.bin/esbuild" browser-consumer.ts --bundle --platform=browser --format=esm \
  --outdir=browser-build

uv venv "$work/venv" --python "${LEARNING_TEST_PYTHON:-python3}"
uv pip install --python "$work/venv/bin/python" "$work"/artifacts/*.whl
mkdir "$work/consumer-tests"
cp "$project"/python/tests/*.py "$work/consumer-tests/"
"$work/venv/bin/python" -I -m unittest discover -s "$work/consumer-tests"
