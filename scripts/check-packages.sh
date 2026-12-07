#!/usr/bin/env bash
set -euo pipefail

project=$(cd -- "$(dirname -- "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/consumer" "$work/artifacts"
cd "$project"
npm pack --pack-destination "$work/artifacts" --silent
uv build python --out-dir "$work/artifacts"

cd "$work/consumer"
printf '%s\n' '{"name":"learning-consumer","private":true,"type":"module"}' > package.json
npm install --ignore-scripts --no-audit --no-fund "$work"/artifacts/*.tgz
cp "$project/scripts/consumer.ts" "$project/scripts/browser-consumer.ts" .
sed -n '/^```ts$/,/^```$/p' "$project/CAPTURE.md" | sed '/^```/d' > capture-guide.ts
test -s capture-guide.ts
"$project/node_modules/.bin/tsc" --strict --skipLibCheck --target es2022 --module nodenext --typeRoots "$project/node_modules/@types" consumer.ts capture-guide.ts
node consumer.js
cp "$project/scripts/root-consumer.cjs" .
node root-consumer.cjs
"$project/node_modules/.bin/esbuild" browser-consumer.ts --bundle --platform=browser --format=esm --outdir=browser-build

uv venv "$work/venv" --python "${LEARNING_TEST_PYTHON:-python3}"
uv pip install --offline --no-deps --python "$work/venv/bin/python" "$work"/artifacts/*.whl
mkdir "$work/consumer-tests"
cp "$project"/python/tests/test_*.py "$work/consumer-tests/"
LEARNING_SDK_PYPROJECT="$project/python/pyproject.toml" "$work/venv/bin/python" -I -m unittest discover -s "$work/consumer-tests"
