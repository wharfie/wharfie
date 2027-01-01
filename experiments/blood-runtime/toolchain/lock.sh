# Anomaly Blood (MIT, plus THIRD-PARTY-NOTICES.md), release asset 981444486.
# The archive includes the compiler, runtime and matching standard library.
blood_version=0.0.30
blood_commit=c28f09053cb2fdabfd3bd6ee6aa8222ad3614309
blood_url="https://github.com/anomalyco/blood/releases/download/v$blood_version/blood-$blood_version-linux-x86_64.tar.gz"
blood_sha256=634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab
# Independently checked after extraction, including on every reuse.
compiler_sha256=40aa10632fa7fbcbbbd40fef9c830db6f9e4e7b67546ec5d76a7f82db5a077d4
sysroot_sha256=817c87a40bad99e39e4fb1c417b20254113fca61615d1fed8cbdac4a7b394ce0

# Ubuntu 24.04 amd64; use the explicit baseline, never the builder's native CPU.
target=linux-x64
cpu=x86-64
glibc_floor=2.39
llvm=/usr/lib/llvm-18/bin
llvm_version=18.1.3

# Upstream SQLite 3.55.0 (public domain). Both hashes are SHA3, not SHA-256.
sqlite_url=https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip
sqlite_zip_sha3=d1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214
sqlite_c_sha3=0ec0baba5c3f7d2a1b50193495f90d4336bf218d7d10ee29af0c7dedf16d3156
sqlite_source_id='2026-12-07 14:18:39 c63252be05c68d554991a6c822b67595ea358916c16f2c27d1c611000e56a985'
