#!/usr/bin/env bash
# Package mobilegym-data into whitelisted release archives suitable for GitHub Releases.
#
# GitHub Releases enforces a 2 GiB (2,147,483,648 B) per-asset cap. Starting with
# data-v0.2.0, adding mirrored X and Reddit media pushes the full dataset to ~3.0 GB,
# so it is split into two self-contained archives that both extract into `mobilegym-data/`:
#   - mobilegym-data-v<VER>-core.tar.gz   (alipay, bilibili, ebay, ime, map/{cache,explore,vector}, redbook, spotify, themes, wallpapers, weather, wechat_reading, docs)
#   - mobilegym-data-v<VER>-social.tar.gz (x, reddit)
#
# Only explicitly whitelisted paths are packed; local/private files such as
# `map/google_vector.sqlite`, `map/geo.sqlite`, `_artifacts/`, `.DS_Store`, and
# macOS AppleDouble (`._*`) metadata are excluded and verified absent.
#
# Usage:
#   ./scripts/dev/package_data.sh [VERSION] [OUTPUT_DIR]
#   ./scripts/dev/package_data.sh 0.2.0 output/release

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VERSION="${1:-$(python3 -c "import re; s=open('${ROOT_DIR}/bench_env/version.py').read(); print(re.search(r'DATA_VERSION\s*=\s*\"([^\"]+)\"', s).group(1))")}"
OUT_DIR="${2:-${ROOT_DIR}/output/release}"
DATA_LINK="${ROOT_DIR}/mobilegym-data"
MAX_ASSET_BYTES=2147483648 # 2 GiB GitHub Release asset limit

if [[ ! -d "${DATA_LINK}" ]]; then
  echo "ERROR: ${DATA_LINK} does not exist." >&2
  exit 1
fi

REAL_DATA="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${DATA_LINK}")"
DATA_PARENT="$(dirname "${REAL_DATA}")"
DATA_BASE="$(basename "${REAL_DATA}")"

if [[ "${DATA_BASE}" != "mobilegym-data" ]]; then
  echo "ERROR: Resolved data directory basename must be 'mobilegym-data' (got '${DATA_BASE}' at ${REAL_DATA})." >&2
  exit 1
fi

CORE_ITEMS=(
  "mobilegym-data/README.md"
  "mobilegym-data/LICENSE"
  "mobilegym-data/DISCLAIMER.md"
  "mobilegym-data/NOTICE"
  "mobilegym-data/alipay"
  "mobilegym-data/bilibili"
  "mobilegym-data/ebay"
  "mobilegym-data/ime"
  "mobilegym-data/map/cache"
  "mobilegym-data/map/explore"
  "mobilegym-data/map/vector"
  "mobilegym-data/redbook"
  "mobilegym-data/spotify"
  "mobilegym-data/themes"
  "mobilegym-data/wallpapers"
  "mobilegym-data/weather"
  "mobilegym-data/wechat_reading"
)

SOCIAL_ITEMS=(
  "mobilegym-data/reddit"
  "mobilegym-data/x"
)

for item in "${CORE_ITEMS[@]}" "${SOCIAL_ITEMS[@]}"; do
  if [[ ! -e "${DATA_PARENT}/${item}" ]]; then
    echo "ERROR: Required whitelisted path missing: ${DATA_PARENT}/${item}" >&2
    exit 1
  fi
done

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

CORE_TAR="${OUT_DIR}/mobilegym-data-v${VERSION}-core.tar.gz"
SOCIAL_TAR="${OUT_DIR}/mobilegym-data-v${VERSION}-social.tar.gz"
SHA_FILE="${OUT_DIR}/mobilegym-data-v${VERSION}.sha256"

pack_archive() {
  local dest="$1"
  shift
  local items=("$@")
  local tar_extra=()
  # Strip macOS bsdtar xattr/AppleDouble headers so Linux GNU tar extracts cleanly without warnings.
  if tar --no-xattrs -cf /dev/null -T /dev/null >/dev/null 2>&1; then
    tar_extra+=(--no-xattrs)
  fi
  if tar --no-mac-metadata -cf /dev/null -T /dev/null >/dev/null 2>&1; then
    tar_extra+=(--no-mac-metadata)
  fi
  echo "==> Packing $(basename "${dest}")..."
  if command -v pigz >/dev/null 2>&1; then
    COPYFILE_DISABLE=1 tar -C "${DATA_PARENT}" \
      ${tar_extra[@]+"${tar_extra[@]}"} \
      --exclude='.DS_Store' \
      --exclude='._*' \
      --exclude='*.sqlite' \
      --exclude='*.db' \
      -cf - "${items[@]}" | pigz -6 > "${dest}"
  else
    COPYFILE_DISABLE=1 tar -C "${DATA_PARENT}" \
      ${tar_extra[@]+"${tar_extra[@]}"} \
      --exclude='.DS_Store' \
      --exclude='._*' \
      --exclude='*.sqlite' \
      --exclude='*.db' \
      -czf "${dest}" "${items[@]}"
  fi
}

verify_archive() {
  local archive="$1"
  local size
  size="$(python3 -c 'import os, sys; print(os.path.getsize(sys.argv[1]))' "${archive}")"
  if (( size >= MAX_ASSET_BYTES )); then
    echo "ERROR: ${archive} is ${size} bytes (>= 2 GiB GitHub Release limit)!" >&2
    exit 1
  fi
  echo "    Size: ${size} bytes ($(python3 -c "print(f'{${size}/1e9:.2f} GB / {${size}/(1024**3):.2f} GiB')"))"

  local bad
  bad="$(tar -tzf "${archive}" | grep -E '(^|/)(google_vector\.sqlite|geo\.sqlite|_artifacts|\.DS_Store|\._)' || true)"
  if [[ -n "${bad}" ]]; then
    echo "ERROR: Forbidden entries detected in ${archive}:" >&2
    echo "${bad}" | head -n 20 >&2
    exit 1
  fi

  local outside
  outside="$(tar -tzf "${archive}" | grep -v '^mobilegym-data/' || true)"
  if [[ -n "${outside}" ]]; then
    echo "ERROR: Entries outside mobilegym-data/ detected in ${archive}:" >&2
    echo "${outside}" | head -n 20 >&2
    exit 1
  fi

  local count
  count="$(tar -tzf "${archive}" | wc -l | tr -d ' ')"
  echo "    Verified OK: ${count} entries, zero forbidden paths."
}

pack_archive "${CORE_TAR}" "${CORE_ITEMS[@]}"
verify_archive "${CORE_TAR}"

pack_archive "${SOCIAL_TAR}" "${SOCIAL_ITEMS[@]}"
verify_archive "${SOCIAL_TAR}"

(
  cd "${OUT_DIR}"
  shasum -a 256 "$(basename "${CORE_TAR}")" "$(basename "${SOCIAL_TAR}")" > "$(basename "${SHA_FILE}")"
)

echo "==> Checksums written to ${SHA_FILE}:"
cat "${SHA_FILE}"
