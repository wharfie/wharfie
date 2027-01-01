"""Check the pinned drivers' ordered argv and compare what LLD actually read."""

from hashlib import sha256
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile


if not __debug__:
    raise RuntimeError("Assertions are required")
exe, cpu = sys.argv[1:]
root = Path.cwd()
trace = root / f"{exe}.trace"
target = "--target=x86_64-unknown-linux-gnu"
dirs = "-ffile-compilation-dir=. -fdebug-compilation-dir=."
c_sources = ["sqlite3.c", "bridge.c"] if exe == "host" else []


def compilation(args):
    # Blood publishes scratch/o*.o.tmp.<pid>.<nonce>.<index> one level up.
    # The two C outputs use the same suffix but are already in k2-objects.
    out, src = args[-3], args[-1]
    obj = re.fullmatch(r"(cache/v1/ws/[0-9a-f]{32}/f52/k2-objects/)(?:scratch-\d+-\d+/)?"
                       r"([oc][0-9a-f]{64}\.o)\.tmp\.\d+\.\d+\.\d+", str(Path(out).relative_to(root)))
    assert obj, out
    name = Path(src).name
    if name in c_sources:
        assert src == str(root / "storage" / name) and obj[2].startswith("c")
        flags = f"""-c -MD -MF {out}.d {target} -O3 -DSQLITE_THREADSAFE=1
            -DSQLITE_OMIT_LOAD_EXTENSION=1 -DSQLITE_DQS=0 -march={cpu} {dirs}
            -Xclang -header-include-file -Xclang {out}.inc -Xclang -header-include-filtering=none
            -Xclang -header-include-format=textual"""
        label = name + ".o"  # The C cache key includes the staging directory.
    else:
        assert re.fullmatch(r"[0-9a-f]{64}\.ll", name) and obj[2].startswith("o")
        assert Path(src).parent.parent == Path(out).parent
        flags = f"""-c -O3 -march={cpu} -ffp-contract=off -Wno-override-module
            -ffunction-sections -fdata-sections -faddrsig -Werror=frame-larger-than
            {dirs} -fPIC {target}"""
        label = obj[2]
    assert args == flags.split() + ["-o", out, "--", src], args
    return str(root / obj[1] / obj[2]), label, " ".join(args).replace(out, label).replace(src, name)


def refuse(check, args, position, *overrides):
    for flag in overrides:
        try:
            check(args[:position] + [flag] + args[position:])
        except AssertionError:
            print("Rejected recipe override:", flag)
        else:
            raise AssertionError(("accepted override", flag))


labels, outputs, recipes = {}, {}, {}
for file in trace.glob("argv.*"):
    args = file.read_text().splitlines()
    if "-c" not in args:
        assert args[0] == "-E" or "-###" in args or args == ["--version"], args
        continue
    path, label, recipe = compilation(args)
    if not labels:
        refuse(compilation, args, -4, "-mavx2", "-march=native", "-flto", "@opaque.rsp")
    assert path not in labels and label not in recipes
    source, output = (trace / f"compiled{file.suffix}").read_text().splitlines()
    digest, source_path = source.split("  ")
    outputs[path], output_path = output.split("  ")
    assert (source_path, output_path) == (args[-1], args[-3])
    if source_path.endswith(".c"):
        refuse(compilation, args, -4, "-DSQLITE_DQS=1")
        assert digest == sha256(Path(source_path).read_bytes()).hexdigest()
    labels[path] = label
    recipes[label] = f"clang {recipe}  source={digest}"
assert len(outputs) > len(c_sources)
print(f"{len(outputs)} compilations with -march={cpu}")

# Keep the driver's initial --build-id and Blood's later override in order.
gcc = "/usr/lib/gcc/x86_64-linux-gnu/14"
lib = "/lib/x86_64-linux-gnu"
prefix = f"""-z relro --hash-style=gnu --build-id --eh-frame-hdr -m elf_x86_64
    -pie -dynamic-linker /lib64/ld-linux-x86-64.so.2 {lib}/Scrt1.o {lib}/crti.o
    {gcc}/crtbeginS.o --threads=1 -L{gcc} -L{gcc}/../../../../lib64 -L{lib}
    -L/lib/../lib64 -L/usr{lib} -L/usr/lib/../lib64 -L/lib -L/usr/lib""".split()
link = (trace / "link.args").read_text().splitlines()
out = link[-3]
assert out.startswith(f"{root}/.b2-link-") and out.endswith(".tmp")
rosetta = out + ".rosetta.o"
order = out.removesuffix(".tmp") + ".rsp.ver.order"
suffix = f"""--no-dependent-libraries --gc-sections --build-id=none -z relro -z now
    --push-state --as-needed -lm -ldl -lpthread --pop-state --icf=safe -z nopack-relative-relocs
    --symbol-ordering-file={order} --no-warn-symbol-ordering -lgcc --as-needed -lgcc_s
    --no-as-needed -lc -lgcc --as-needed -lgcc_s --no-as-needed {gcc}/crtendS.o {lib}/crtn.o
    -o {out} -Map={trace}/link.map --reproduce={trace}/link.tar""".split()


def linkage(args):
    objects = args[len(prefix):-len(suffix)]
    assert args == prefix + objects + suffix, args
    assert sorted(objects) == sorted([*outputs, rosetta]), objects
    assert [labels[p] for p in objects[objects.index(rosetta) + 1:]] == [s + ".o" for s in c_sources]


linkage(link)
refuse(linkage, link, -4, "--no-gc-sections", "--build-id=sha1", "@opaque.rsp")
refuse(linkage, link, len(prefix), "/tmp/unobserved.o")
labels[rosetta] = "blood.rosetta.o"
labels[order] = "symbols.order"

# --reproduce captures the selected files including linker scripts, libraries
# and transient objects. Read in place; never extract or upload the archive.
inputs = {}
with tarfile.open(trace / "link.tar") as archive:
    for member in archive:
        path = "/" + member.name.partition("/")[2]
        if member.isfile() and path not in ("/response.txt", "/version.txt"):
            data = archive.extractfile(member).read()
            inputs[path] = sha256(data).hexdigest()
            if path == rosetta:
                with tempfile.NamedTemporaryFile() as obj:
                    obj.write(data)
                    obj.flush()
                    sections = subprocess.check_output(["readelf", "-SW", obj.name], text=True)
                assert not re.search(r"^\s*\[\s*\d+\].*\s\S*X\S*\s+\d+\s+\d+\s+\d+\s*$", sections, re.M), sections
                (trace / "rosetta.sections").write_text(sections)
order_hash, order_path = (trace / "order").read_text().strip().split("  ")
assert order_path == order and inputs.setdefault(order, order_hash) == order_hash
for path, digest in outputs.items():
    assert inputs[path] == digest, path
crt = {p for p in prefix + suffix if p.endswith(".o")}
for path in crt:
    assert inputs[path] == sha256(Path(path).read_bytes()).hexdigest(), path
assert labels.keys() <= inputs.keys()
libraries = inputs.keys() - labels.keys() - crt
assert {"libgcc.a", "libgcc_s.so.1", "libc.so.6", "libm.so.6"} <= {Path(p).name for p in libraries}, libraries
for path in libraries:
    assert path.startswith(("/lib/", "/lib64/", "/usr/lib/")) and "libsqlite" not in path, path
    assert re.fullmatch(r"(?:lib|ld-)[\w.-]+\.(?:a|so(?:\.\d+)*)", Path(path).name), path

# Blood itself supplies a one-byte data marker, never a code producer. Check
# each FFI definition under its contributing input section, not just by name.
symbols = set()
if c_sources:
    symbols.update(re.findall(r'"((?:probe|sqlite3)_\w+)"', (root / "storage/package.blood").read_text()))
    symbols.update("sqlite3_open_v2 sqlite3_prepare_v2 sqlite3_bind_blob64 "
                   "sqlite3_column_blob sqlite3_column_bytes".split())
marker, section = [], ""
for line in (trace / "link.map").read_text().splitlines():
    fields = line.split(maxsplit=4)
    if len(fields) != 5:
        continue
    item = fields[4]
    if ":(" in item:
        section = item
        if item.startswith(rosetta + ":"):
            marker.append((fields[2], item[len(rosetta):]))
    elif item in symbols:
        provider = "bridge.c.o" if item.startswith("probe_") else "sqlite3.c.o"
        assert section.endswith(":(.text)") and labels[section.removesuffix(":(.text)")] == provider, item
        symbols.remove(item)
assert not symbols, symbols
assert marker == [("1", ":(.data.__blood_rosetta)")], marker

with (trace / "recipe").open("w") as manifest:
    for label in sorted(recipes):
        print(recipes[label], file=manifest)
    labels.update({out: exe, f"--symbol-ordering-file={order}": "--symbol-ordering-file=symbols.order"})
    print("ld.lld", *(labels.get(a, a).replace(str(trace), "trace") for a in link), file=manifest)
    for label, digest in sorted((labels.get(p, p), h) for p, h in inputs.items()):
        print(digest, label, file=manifest)
print(f"Verified {len(inputs)} link inputs and their producers for {exe}")
