/*
 * Records every change a process makes to the files under one directory.
 *
 * vanwinkle preloads this into a release's commands (LD_PRELOAD on Linux,
 * DYLD_INSERT_LIBRARIES on macOS). Each successful call that changes a file
 * under VANWINKLE_RECORD_ROOT appends one record, with the data, to
 * VANWINKLE_RECORD_TRACE. A killed process loses nothing it already handed to
 * the kernel, so what a crash can leave behind is a prefix of that trace.
 * Calls that force changes to disk are recorded too, for what losing power
 * can leave behind.
 *
 * With VANWINKLE_RECORD_ROOM it also counts the writes that need more room on
 * the disk, and from a given one on refuses them, as a full disk does. With
 * VANWINKLE_RECORD_GATE it counts the moments where another process matters
 * (SQLite's locks, and changes to names), and waits at a given one.
 *
 * A record is written with one append, after the call and before it returns.
 * So changes ordered by a lock, a pipe or a thread join are in the trace in
 * that order, across threads and processes, without a lock here.
 *
 * Calls this misses (a statically linked program, raw system calls, writes
 * through a shared mapping) are noticed by src/crash/writes.ts, which checks
 * that replaying the trace gives the files the run really left.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <unistd.h>

#ifdef __APPLE__
#include <copyfile.h>
#include <sys/clonefile.h>
extern int fdatasync(int); /* exists, but no header declares it */
/* Calls made from this library are not interposed, so the plain name is the real function. */
#define REAL(name) name
#define HOOK_AS(id, target, ret, params) \
  static ret hook_##id params; \
  __attribute__((used, section("__DATA,__interpose"))) static const struct { const void *hook, *real; } \
    interpose_##id = { (const void *)hook_##id, (const void *)target }; \
  static ret hook_##id params
#define HOOK(ret, name, params) HOOK_AS(name, name, ret, params)
#else
#include <dlfcn.h>
#include <stdio_ext.h>
#include <sys/ioctl.h>
#include <sys/sendfile.h>
#include <sys/syscall.h>
#ifndef FICLONE
#define FICLONE 0x40049409
#endif
#ifndef FICLONERANGE
#define FICLONERANGE 0x4020940d
#endif
#ifndef RENAME_EXCHANGE
#define RENAME_EXCHANGE 2
#endif
#define REAL(name) (__extension__({ \
  static void *found; \
  if (!found) found = dlsym(RTLD_NEXT, #name); \
  (__typeof__(&name))found; }))
#define HOOK(ret, name, params) __attribute__((visibility("default"))) ret name params
#endif

/* Kept in step with src/crash/writes.ts. Native byte order. */
struct record {
  uint32_t magic;
  uint32_t op;
  uint32_t mode;
  uint32_t path_length;
  uint32_t second_length;
  uint32_t durable; /* W: on disk when the call returned. P: a new name for data that was complete elsewhere. */
  int64_t offset;
  uint64_t data_length;
};
#define MAGIC 0x564e574bu

static char root[PATH_MAX];
static char trace_path[PATH_MAX];
static size_t root_length;
static int trace = -1;
static dev_t trace_device;
static ino_t trace_inode;
/* Shared by every process of the run: how many writes that need room succeed, and how many there were. */
static struct room { uint64_t limit, count; } *room;
/* Shared too: the moment to wait at, how many there were, whether it was reached, and whether to go on. */
static struct gate { uint64_t at, count, reached, resume; } *gate;
static int configured; /* 0: not looked yet, 1: recording, -1: off */

static void open_trace(void) {
  int fd = REAL(open)(trace_path, O_WRONLY | O_APPEND | O_CLOEXEC);
  if (fd < 0) return;
  /* Out of the way of programs that expect the lowest numbers. */
  int high = fcntl(fd, F_DUPFD_CLOEXEC, 200);
  if (high >= 0) { close(fd); fd = high; }
  struct stat st;
  if (fstat(fd, &st) == 0) { trace_device = st.st_dev; trace_inode = st.st_ino; }
  trace = fd;
}

static void *shared(const char *variable, size_t size) {
  const char *path = getenv(variable);
  int fd = path ? REAL(open)(path, O_RDWR | O_CLOEXEC) : -1;
  if (fd < 0) return NULL;
  void *mapped = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  close(fd);
  return mapped == MAP_FAILED ? NULL : mapped;
}

static int recording(void) {
  if (configured) return configured > 0;
  const char *directory = getenv("VANWINKLE_RECORD_ROOT");
  const char *file = getenv("VANWINKLE_RECORD_TRACE");
  if (!directory || !file || strlen(directory) >= PATH_MAX || strlen(file) >= PATH_MAX) { configured = -1; return 0; }
  strcpy(root, directory);
  strcpy(trace_path, file);
  root_length = strlen(root);
  open_trace();
  room = shared("VANWINKLE_RECORD_ROOM", sizeof *room);
  gate = shared("VANWINKLE_RECORD_GATE", sizeof *gate);
  configured = 1;
  return 1;
}

__attribute__((constructor)) static void start(void) { int saved = errno; recording(); errno = saved; }

/* The path below the root, starting with a slash, or NULL when it is elsewhere. */
static const char *inside(const char *path) {
  return strncmp(path, root, root_length) == 0 && path[root_length] == '/' ? path + root_length : NULL;
}

static void meet(const char *path, const char *what);

static void emit_as(uint32_t durable, char op, const char *path, const char *second, uint32_t mode, int64_t offset, const struct iovec *data, int count, size_t length) {
  /* A program may have closed our descriptor and got its number for a file of its own. */
  struct stat st;
  if (trace < 0 || fstat(trace, &st) != 0 || st.st_dev != trace_device || st.st_ino != trace_inode) open_trace();
  if (trace < 0) return;
  struct record header = { MAGIC, (uint32_t)op, mode, (uint32_t)strlen(path), second ? (uint32_t)strlen(second) : 0, durable, offset, length };
  struct iovec small[8], *parts = small;
  if (count > 5 && !(parts = malloc((size_t)(count + 3) * sizeof *parts))) return;
  parts[0] = (struct iovec){ &header, sizeof header };
  parts[1] = (struct iovec){ (void *)path, header.path_length };
  parts[2] = (struct iovec){ (void *)(second ? second : ""), header.second_length };
  size_t left = length;
  int used = 3;
  for (int i = 0; i < count && left; i++) {
    size_t take = data[i].iov_len < left ? data[i].iov_len : left;
    if (take) parts[used++] = (struct iovec){ data[i].iov_base, take };
    left -= take;
  }
  /* A short write leaves a torn record, which the reader reports. */
  if (used <= IOV_MAX) {
    ssize_t written;
    do written = REAL(writev)(trace, parts, used); while (written < 0 && errno == EINTR);
  } else {
    /* Too many pieces for one append: leave a record that cannot be read. */
    ssize_t ignored = REAL(write)(trace, "torn", 4);
    (void)ignored;
  }
  if (parts != small) free(parts);
  if (gate && strchr("CDELPRSU", op)) meet(path, (const char[]){ op, 0 });
}

#define emit(...) emit_as(0, __VA_ARGS__)

/*
 * G: a moment where another process can come in between. Its place in the
 * count is the mode. The second name is the change it comes after, or for a
 * lock what is about to happen.
 */
static void meet(const char *path, const char *what) {
  uint64_t place = __atomic_fetch_add(&gate->count, 1, __ATOMIC_SEQ_CST);
  emit('G', path, what, (uint32_t)place, 0, NULL, 0, 0);
  if (place != gate->at) return;
  __atomic_store_n(&gate->reached, 1, __ATOMIC_SEQ_CST);
  /* At most ten minutes, in case nobody is left to say so. */
  for (int i = 0; i < 300000 && !__atomic_load_n(&gate->resume, __ATOMIC_SEQ_CST); i++) usleep(2000);
}

static int name_of(int fd, char *buffer) {
#ifdef __APPLE__
  if (fcntl(fd, F_GETPATH, buffer) != 0) return 0;
#else
  char link[64];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t length = readlink(link, buffer, PATH_MAX - 1);
  if (length <= 0) return 0;
  buffer[length] = 0;
#endif
  return 1;
}

/* The path of an open regular file that still has a name under the root. */
static const char *descriptor_path(int fd, char *buffer, struct stat *st) {
  if (fstat(fd, st) != 0 || !S_ISREG(st->st_mode) || st->st_nlink == 0) return NULL;
  return name_of(fd, buffer) ? inside(buffer) : NULL;
}

/* An absolute path whose directories are resolved, but not its last part. */
static int resolve(int dirfd, const char *path, char *out) {
  char joined[PATH_MAX * 2], parent[PATH_MAX];
  if (path[0] == '/') {
    if (strlen(path) >= sizeof joined) return 0;
    strcpy(joined, path);
  } else {
    if (dirfd == AT_FDCWD) {
      if (!getcwd(parent, sizeof parent)) return 0;
    } else {
#ifdef __APPLE__
      if (fcntl(dirfd, F_GETPATH, parent) != 0) return 0;
#else
      char link[64];
      snprintf(link, sizeof link, "/proc/self/fd/%d", dirfd);
      ssize_t length = readlink(link, parent, sizeof parent - 1);
      if (length <= 0) return 0;
      parent[length] = 0;
#endif
    }
    if (snprintf(joined, sizeof joined, "%s/%s", parent, path) >= (int)sizeof joined) return 0;
  }
  size_t length = strlen(joined);
  while (length > 1 && joined[length - 1] == '/') joined[--length] = 0;
  char *slash = strrchr(joined, '/');
  const char *name = slash + 1;
  if (!*name || strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return realpath(joined, out) != NULL;
  *slash = 0;
  if (!realpath(*joined ? joined : "/", parent)) return 0;
  return snprintf(out, PATH_MAX, "%s/%s", strcmp(parent, "/") == 0 ? "" : parent, name) < PATH_MAX;
}

/* The whole file as it is now, as one change. */
static void put(const char *path, const char *relative, uint32_t durable) {
  int fd = REAL(open)(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return;
  struct stat st;
  if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode)) {
    size_t size = (size_t)st.st_size;
    void *data = size ? mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0) : NULL;
    if (data != MAP_FAILED) {
      struct iovec part = { data, size };
      emit_as(durable, 'P', relative, NULL, st.st_mode & 07777, 0, &part, size ? 1 : 0, size);
      if (size) munmap(data, size);
    }
  }
  close(fd);
}

static void put_descriptor(int fd, uint32_t durable) {
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st);
  if (relative) put(buffer, relative, durable);
}

/*
 * N: a write that needs room, before it happens. Its place in the count is
 * the mode, and its length the second name. True when the disk is full.
 */
static int refused(const char *relative, off_t offset, size_t length) {
  char size[32];
  snprintf(size, sizeof size, "%zu", length);
  uint64_t place = __atomic_fetch_add(&room->count, 1, __ATOMIC_SEQ_CST);
  emit('N', relative, size, (uint32_t)place, offset, NULL, 0, 0);
  return place >= room->limit;
}

#ifdef __APPLE__
/* Set during a copy that was already asked about as a whole. */
static __thread int copying;
#else
#define copying 0
#endif

/*
 * Whether the disk is too full for a write, which then must fail with ENOSPC.
 * Only a write past the end of a file needs room. Creating an empty file does
 * not, and neither does setting a size, which leaves a hole.
 */
static int full(int fd, off_t offset, size_t length) {
  if (!length || !recording() || !room || copying) return 0;
  int saved = errno, result = 0;
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st);
  if (relative) {
    int flags = fcntl(fd, F_GETFL);
    if (flags != -1 && (flags & O_APPEND)) offset = st.st_size;
    else if (offset < 0) offset = lseek(fd, 0, SEEK_CUR);
    if (offset + (off_t)length > st.st_size) result = refused(relative, offset, length);
  }
  errno = result ? ENOSPC : saved;
  return result;
}

static size_t total(const struct iovec *parts, int count) {
  size_t length = 0;
  for (int i = 0; i < count; i++) length += parts[i].iov_len;
  return length;
}

static void wrote_as(int durable, int fd, off_t offset, const struct iovec *data, int count, ssize_t length) {
  if (length <= 0 || !recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st);
  if (relative) {
    /* Without an offset of its own, the write ended where the descriptor is now. */
    if (offset < 0) offset = lseek(fd, 0, SEEK_CUR) - length;
    int flags = fcntl(fd, F_GETFL);
    emit_as(durable || (flags != -1 && (flags & (O_SYNC | O_DSYNC)) != 0), 'W', relative, NULL, st.st_mode & 07777, offset, data, count, (size_t)length);
  }
  errno = saved;
}

#define wrote(...) wrote_as(0, __VA_ARGS__)

static void opened(int fd, int flags) {
  if (fd < 0 || !(flags & (O_CREAT | O_TRUNC)) || !recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st);
  if (relative) {
    if (flags & O_CREAT) emit('C', relative, NULL, st.st_mode & 07777, 0, NULL, 0, 0);
    if (flags & O_TRUNC) emit('T', relative, NULL, 0, 0, NULL, 0, 0);
  }
  errno = saved;
}

/* After a call that may have changed the file's size. */
static void resized(int fd) {
  if (!recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st);
  if (relative) emit('T', relative, NULL, 0, st.st_size, NULL, 0, 0);
  errno = saved;
}

static void resized_path(const char *path) {
  if (!recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  if (realpath(path, buffer) && inside(buffer) && stat(buffer, &st) == 0) emit('T', inside(buffer), NULL, 0, st.st_size, NULL, 0, 0);
  errno = saved;
}

/* One change to a name: U (removed), D (new directory), M (mode). */
static void named(char op, int dirfd, const char *path, int follow) {
  if (!recording()) return;
  int saved = errno;
  char buffer[PATH_MAX], target[PATH_MAX];
  struct stat st;
  const char *found = resolve(dirfd, path, buffer) ? buffer : NULL;
  if (found && follow) found = realpath(buffer, target);
  if (found && inside(found)) {
    uint32_t mode = op != 'U' && lstat(found, &st) == 0 ? st.st_mode & 07777 : 0;
    emit(op, inside(found), NULL, mode, 0, NULL, 0, 0);
  }
  errno = saved;
}

static void moved(int from_dir, const char *from, int to_dir, const char *to, int exchanged) {
  if (!recording()) return;
  int saved = errno;
  char source[PATH_MAX], target[PATH_MAX];
  if (resolve(from_dir, from, source) && resolve(to_dir, to, target)) {
    const char *was = inside(source), *now = inside(target);
    if (exchanged && (was || now)) emit('E', was ? was : "", now ? now : "", 0, 0, NULL, 0, 0);
    else if (was && now) emit('R', was, now, 0, 0, NULL, 0, 0);
    /* Whether it was synced where it came from is not known, so it counts as synced. */
    else if (now) put(target, now, 1);
    else if (was) emit('U', was, NULL, 0, 0, NULL, 0, 0);
  }
  errno = saved;
}

static void linked(int from_dir, const char *from, int to_dir, const char *to, int follow) {
  if (!recording()) return;
  int saved = errno;
  char source[PATH_MAX], target[PATH_MAX], real[PATH_MAX];
  if (resolve(to_dir, to, target) && inside(target)) {
    const char *existing = resolve(from_dir, from, source) ? source : NULL;
    if (existing && follow) existing = realpath(source, real);
    if (existing && inside(existing)) emit('L', inside(existing), inside(target), 0, 0, NULL, 0, 0);
    else put(target, inside(target), 1);
  }
  errno = saved;
}

static void symlinked(const char *content, int dirfd, const char *path) {
  if (!recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  if (resolve(dirfd, path, buffer) && inside(buffer)) emit('S', inside(buffer), content, 0, 0, NULL, 0, 0);
  errno = saved;
}

#ifdef __APPLE__
static void put_path(int dirfd, const char *path, uint32_t durable) {
  if (!recording()) return;
  int saved = errno;
  char buffer[PATH_MAX], real[PATH_MAX];
  if (resolve(dirfd, path, buffer) && realpath(buffer, real) && inside(real)) put(real, inside(real), durable);
  errno = saved;
}
#endif

static void mode_changed(int fd) {
  if (!recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st);
  if (relative) emit('M', relative, NULL, st.st_mode & 07777, 0, NULL, 0, 0);
  errno = saved;
}

/* F: this file's data, or this directory's names, are on disk. */
static void synced(int fd) {
  if (!recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  if (fstat(fd, &st) == 0 && st.st_nlink > 0 && (S_ISREG(st.st_mode) || S_ISDIR(st.st_mode)) && name_of(fd, buffer)) {
    const char *relative = strcmp(buffer, root) == 0 ? "/" : inside(buffer);
    if (relative) emit('F', relative, NULL, 0, 0, NULL, 0, 0);
  }
  errno = saved;
}

/*
 * SQLite locks bytes of the database, and in WAL mode of its -shm file
 * (os_unix.c and wal.c). The rest of its locks add no moment of their own.
 */
static void locking(int fd, int command, const struct flock *lock) {
  if (command != F_SETLK && command != F_SETLKW
#ifdef F_OFD_SETLK
      && command != F_OFD_SETLK && command != F_OFD_SETLKW
#endif
  ) return;
  if (!recording() || !gate || lock->l_whence != SEEK_SET) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st), *what = NULL;
  if (relative) {
    size_t length = strlen(relative);
    if (length > 4 && strcmp(relative + length - 4, "-shm") == 0) {
      if (lock->l_start == 120) what = lock->l_type == F_WRLCK ? "write" : lock->l_type == F_UNLCK ? "hold" : NULL;
      else if (lock->l_start > 122 && lock->l_start < 128 && lock->l_type == F_RDLCK) what = "read";
    } else if (lock->l_start == 0x40000001 && lock->l_type == F_WRLCK) what = "write";
    /* The first step to a read lock. Waiting after it would keep every writer out. */
    else if (lock->l_start == 0x40000000 && lock->l_type == F_RDLCK) what = "read";
    else if (lock->l_start == 0x40000002 && lock->l_len == 510 && lock->l_type == F_WRLCK) what = "hold";
  }
  if (what) meet(relative, what);
  errno = saved;
}

/* ---- calls both systems have ---- */

#ifdef O_TMPFILE
#define TAKES_MODE(flags) (((flags) & O_CREAT) || ((flags) & O_TMPFILE) == O_TMPFILE)
#else
#define TAKES_MODE(flags) ((flags) & O_CREAT)
#endif
#define MODE_ARGUMENT(last) \
  mode_t mode = 0; \
  if (TAKES_MODE(flags)) { va_list list; va_start(list, last); mode = (mode_t)va_arg(list, int); va_end(list); }

HOOK(int, open, (const char *path, int flags, ...)) {
  MODE_ARGUMENT(flags)
  int fd = REAL(open)(path, flags, mode);
  opened(fd, flags);
  return fd;
}
HOOK(int, openat, (int dirfd, const char *path, int flags, ...)) {
  MODE_ARGUMENT(flags)
  int fd = REAL(openat)(dirfd, path, flags, mode);
  opened(fd, flags);
  return fd;
}
HOOK(int, creat, (const char *path, mode_t mode)) {
  int fd = REAL(creat)(path, mode);
  opened(fd, O_CREAT | O_TRUNC);
  return fd;
}
HOOK(int, mkstemp, (char *template)) {
  int fd = REAL(mkstemp)(template);
  opened(fd, O_CREAT);
  return fd;
}
HOOK(int, mkstemps, (char *template, int suffix)) {
  int fd = REAL(mkstemps)(template, suffix);
  opened(fd, O_CREAT);
  return fd;
}
HOOK(int, mkostemp, (char *template, int flags)) {
  int fd = REAL(mkostemp)(template, flags);
  opened(fd, O_CREAT);
  return fd;
}
HOOK(char *, mkdtemp, (char *template)) {
  char *path = REAL(mkdtemp)(template);
  if (path) named('D', AT_FDCWD, path, 0);
  return path;
}
HOOK(ssize_t, write, (int fd, const void *data, size_t length)) {
  if (full(fd, -1, length)) return -1;
  ssize_t done = REAL(write)(fd, data, length);
  struct iovec part = { (void *)data, length };
  wrote(fd, -1, &part, 1, done);
  return done;
}
HOOK(ssize_t, writev, (int fd, const struct iovec *parts, int count)) {
  if (full(fd, -1, total(parts, count))) return -1;
  ssize_t done = REAL(writev)(fd, parts, count);
  wrote(fd, -1, parts, count, done);
  return done;
}
HOOK(ssize_t, pwrite, (int fd, const void *data, size_t length, off_t offset)) {
  if (full(fd, offset, length)) return -1;
  ssize_t done = REAL(pwrite)(fd, data, length, offset);
  struct iovec part = { (void *)data, length };
  wrote(fd, offset, &part, 1, done);
  return done;
}
HOOK(int, fsync, (int fd)) {
  int result = REAL(fsync)(fd);
  if (result == 0) synced(fd);
  return result;
}
HOOK(int, fdatasync, (int fd)) {
  int result = REAL(fdatasync)(fd);
  if (result == 0) synced(fd);
  return result;
}
HOOK(int, ftruncate, (int fd, off_t length)) {
  int result = REAL(ftruncate)(fd, length);
  if (result == 0) resized(fd);
  return result;
}
HOOK(int, truncate, (const char *path, off_t length)) {
  int result = REAL(truncate)(path, length);
  if (result == 0) resized_path(path);
  return result;
}
HOOK(int, unlink, (const char *path)) {
  int result = REAL(unlink)(path);
  if (result == 0) named('U', AT_FDCWD, path, 0);
  return result;
}
HOOK(int, unlinkat, (int dirfd, const char *path, int flags)) {
  int result = REAL(unlinkat)(dirfd, path, flags);
  if (result == 0) named('U', dirfd, path, 0);
  return result;
}
HOOK(int, rmdir, (const char *path)) {
  int result = REAL(rmdir)(path);
  if (result == 0) named('U', AT_FDCWD, path, 0);
  return result;
}
HOOK(int, remove, (const char *path)) {
  int result = REAL(remove)(path);
  if (result == 0) named('U', AT_FDCWD, path, 0);
  return result;
}
HOOK(int, rename, (const char *from, const char *to)) {
  int result = REAL(rename)(from, to);
  if (result == 0) moved(AT_FDCWD, from, AT_FDCWD, to, 0);
  return result;
}
HOOK(int, renameat, (int from_dir, const char *from, int to_dir, const char *to)) {
  int result = REAL(renameat)(from_dir, from, to_dir, to);
  if (result == 0) moved(from_dir, from, to_dir, to, 0);
  return result;
}
HOOK(int, link, (const char *from, const char *to)) {
  int result = REAL(link)(from, to);
#ifdef __APPLE__
  if (result == 0) linked(AT_FDCWD, from, AT_FDCWD, to, 1);
#else
  if (result == 0) linked(AT_FDCWD, from, AT_FDCWD, to, 0);
#endif
  return result;
}
HOOK(int, linkat, (int from_dir, const char *from, int to_dir, const char *to, int flags)) {
  int result = REAL(linkat)(from_dir, from, to_dir, to, flags);
  if (result == 0) linked(from_dir, from, to_dir, to, flags & AT_SYMLINK_FOLLOW);
  return result;
}
HOOK(int, symlink, (const char *content, const char *path)) {
  int result = REAL(symlink)(content, path);
  if (result == 0) symlinked(content, AT_FDCWD, path);
  return result;
}
HOOK(int, symlinkat, (const char *content, int dirfd, const char *path)) {
  int result = REAL(symlinkat)(content, dirfd, path);
  if (result == 0) symlinked(content, dirfd, path);
  return result;
}
HOOK(int, mkdir, (const char *path, mode_t mode)) {
  int result = REAL(mkdir)(path, mode);
  if (result == 0) named('D', AT_FDCWD, path, 0);
  return result;
}
HOOK(int, mkdirat, (int dirfd, const char *path, mode_t mode)) {
  int result = REAL(mkdirat)(dirfd, path, mode);
  if (result == 0) named('D', dirfd, path, 0);
  return result;
}
HOOK(int, chmod, (const char *path, mode_t mode)) {
  int result = REAL(chmod)(path, mode);
  if (result == 0) named('M', AT_FDCWD, path, 1);
  return result;
}
HOOK(int, fchmod, (int fd, mode_t mode)) {
  int result = REAL(fchmod)(fd, mode);
  if (result == 0) mode_changed(fd);
  return result;
}
HOOK(int, fchmodat, (int dirfd, const char *path, mode_t mode, int flags)) {
  int result = REAL(fchmodat)(dirfd, path, mode, flags);
  if (result == 0) named('M', dirfd, path, !(flags & AT_SYMLINK_NOFOLLOW));
  return result;
}

#ifdef __APPLE__

HOOK(ssize_t, pwritev, (int fd, const struct iovec *parts, int count, off_t offset)) {
  if (full(fd, offset, total(parts, count))) return -1;
  ssize_t done = pwritev(fd, parts, count, offset);
  wrote(fd, offset, parts, count, done);
  return done;
}
HOOK(int, renamex_np, (const char *from, const char *to, unsigned int flags)) {
  int result = renamex_np(from, to, flags);
  if (result == 0) moved(AT_FDCWD, from, AT_FDCWD, to, (flags & RENAME_SWAP) != 0);
  return result;
}
HOOK(int, renameatx_np, (int from_dir, const char *from, int to_dir, const char *to, unsigned int flags)) {
  int result = renameatx_np(from_dir, from, to_dir, to, flags);
  if (result == 0) moved(from_dir, from, to_dir, to, (flags & RENAME_SWAP) != 0);
  return result;
}
HOOK(int, clonefile, (const char *from, const char *to, uint32_t flags)) {
  int result = clonefile(from, to, flags);
  if (result == 0) put_path(AT_FDCWD, to, 1);
  return result;
}
HOOK(int, clonefileat, (int from_dir, const char *from, int to_dir, const char *to, uint32_t flags)) {
  int result = clonefileat(from_dir, from, to_dir, to, flags);
  if (result == 0) put_path(to_dir, to, 1);
  return result;
}
HOOK(int, fclonefileat, (int from, int to_dir, const char *to, uint32_t flags)) {
  int result = fclonefileat(from, to_dir, to, flags);
  if (result == 0) put_path(to_dir, to, 1);
  return result;
}
/* A clone shares its data with the original, so it needs no room. */
static int copy_refused(const char *from, const char *to, copyfile_flags_t flags) {
  if (!to || !(flags & COPYFILE_DATA) || (flags & (COPYFILE_CLONE | COPYFILE_CLONE_FORCE)) || !recording() || !room) return 0;
  int saved = errno, result = 0;
  char buffer[PATH_MAX];
  struct stat st;
  if (stat(from, &st) == 0 && S_ISREG(st.st_mode) && st.st_size && resolve(AT_FDCWD, to, buffer) && inside(buffer)) {
    result = refused(inside(buffer), 0, (size_t)st.st_size);
  }
  errno = result ? ENOSPC : saved;
  return result;
}
HOOK(int, copyfile, (const char *from, const char *to, copyfile_state_t state, copyfile_flags_t flags)) {
  if (copy_refused(from, to, flags)) return -1;
  copying++;
  int result = copyfile(from, to, state, flags);
  copying--;
  if (result == 0 && to) put_path(AT_FDCWD, to, (flags & (COPYFILE_CLONE | COPYFILE_CLONE_FORCE)) != 0);
  return result;
}
HOOK(int, fcopyfile, (int from, int to, copyfile_state_t state, copyfile_flags_t flags)) {
  struct stat st;
  if ((flags & COPYFILE_DATA) && fstat(from, &st) == 0 && full(to, 0, (size_t)st.st_size)) return -1;
  copying++;
  int result = fcopyfile(from, to, state, flags);
  copying--;
  if (result == 0 && recording()) { int saved = errno; put_descriptor(to, 0); errno = saved; }
  return result;
}

HOOK(int, fcntl, (int fd, int command, ...)) {
  va_list list;
  va_start(list, command);
  void *argument = va_arg(list, void *);
  va_end(list);
  locking(fd, command, argument);
  int result = fcntl(fd, command, argument);
  if (result != -1 && (command == F_FULLFSYNC || command == F_BARRIERFSYNC)) synced(fd);
  return result;
}

/* What the C library calls itself, for example from fwrite. */
extern int open_nocancel(const char *, int, ...) __asm("_open$NOCANCEL");
extern int openat_nocancel(int, const char *, int, ...) __asm("_openat$NOCANCEL");
extern ssize_t write_nocancel(int, const void *, size_t) __asm("_write$NOCANCEL");
extern ssize_t writev_nocancel(int, const struct iovec *, int) __asm("_writev$NOCANCEL");
extern ssize_t pwrite_nocancel(int, const void *, size_t, off_t) __asm("_pwrite$NOCANCEL");

HOOK(int, open_nocancel, (const char *path, int flags, ...)) {
  MODE_ARGUMENT(flags)
  int fd = open_nocancel(path, flags, mode);
  opened(fd, flags);
  return fd;
}
HOOK(int, openat_nocancel, (int dirfd, const char *path, int flags, ...)) {
  MODE_ARGUMENT(flags)
  int fd = openat_nocancel(dirfd, path, flags, mode);
  opened(fd, flags);
  return fd;
}
HOOK(ssize_t, write_nocancel, (int fd, const void *data, size_t length)) {
  if (full(fd, -1, length)) return -1;
  ssize_t done = write_nocancel(fd, data, length);
  struct iovec part = { (void *)data, length };
  wrote(fd, -1, &part, 1, done);
  return done;
}
HOOK(ssize_t, writev_nocancel, (int fd, const struct iovec *parts, int count)) {
  if (full(fd, -1, total(parts, count))) return -1;
  ssize_t done = writev_nocancel(fd, parts, count);
  wrote(fd, -1, parts, count, done);
  return done;
}
HOOK(ssize_t, pwrite_nocancel, (int fd, const void *data, size_t length, off_t offset)) {
  if (full(fd, offset, length)) return -1;
  ssize_t done = pwrite_nocancel(fd, data, length, offset);
  struct iovec part = { (void *)data, length };
  wrote(fd, offset, &part, 1, done);
  return done;
}

#else /* Linux */

/* The kernel moved the data, so read it back. */
static void copied(int fd, off_t offset, ssize_t length) {
  if (length <= 0 || !recording()) return;
  int saved = errno;
  char buffer[PATH_MAX];
  struct stat st;
  const char *relative = descriptor_path(fd, buffer, &st);
  int from = relative ? REAL(open)(buffer, O_RDONLY | O_CLOEXEC) : -1;
  if (from >= 0) {
    if (offset < 0) offset = lseek(fd, 0, SEEK_CUR) - length;
    size_t size = 1 << 20;
    char *chunk = malloc(size);
    while (chunk && length > 0) {
      ssize_t got = pread(from, chunk, (size_t)length < size ? (size_t)length : size, offset);
      if (got <= 0) break;
      struct iovec part = { chunk, (size_t)got };
      emit('W', relative, NULL, st.st_mode & 07777, offset, &part, 1, (size_t)got);
      offset += got;
      length -= got;
    }
    free(chunk);
    close(from);
  }
  errno = saved;
}

/* `full` for a copy, which may ask for more than the source has left. */
static int copy_full(int to, off_t to_offset, int from, off_t from_offset, size_t length) {
  if (!room) return 0;
  int saved = errno;
  struct stat st;
  if (fstat(from, &st) == 0 && S_ISREG(st.st_mode)) {
    if (from_offset < 0) from_offset = lseek(from, 0, SEEK_CUR);
    off_t left = st.st_size > from_offset ? st.st_size - from_offset : 0;
    if ((uint64_t)left < length) length = (size_t)left;
  }
  errno = saved;
  return full(to, to_offset, length);
}

HOOK(ssize_t, pwritev, (int fd, const struct iovec *parts, int count, off_t offset)) {
  if (full(fd, offset, total(parts, count))) return -1;
  ssize_t done = REAL(pwritev)(fd, parts, count, offset);
  wrote(fd, offset, parts, count, done);
  return done;
}
/* pwritev with flags for this one write, in glibc 2.26 and musl 1.2.5. Python's os.pwritev is this one. */
#ifndef RWF_DSYNC
#define RWF_DSYNC 2
#endif
#ifndef RWF_SYNC
#define RWF_SYNC 4
#endif
#ifndef RWF_APPEND
#define RWF_APPEND 16
#endif
extern ssize_t pwritev2(int, const struct iovec *, int, off_t, int);
static off_t size_of(int fd) {
  struct stat st;
  return fstat(fd, &st) == 0 ? st.st_size : 0;
}
#define PWRITEV2(name, offset_type) \
  HOOK(ssize_t, name, (int fd, const struct iovec *parts, int count, offset_type offset, int flags)) { \
    if (full(fd, flags & RWF_APPEND ? size_of(fd) : offset, total(parts, count))) return -1; \
    ssize_t done = REAL(name)(fd, parts, count, offset, flags); \
    if (done > 0) wrote_as((flags & (RWF_SYNC | RWF_DSYNC)) != 0, fd, flags & RWF_APPEND ? size_of(fd) - done : offset, parts, count, done); \
    return done; \
  }
PWRITEV2(pwritev2, off_t)
HOOK(int, fallocate, (int fd, int mode, off_t offset, off_t length)) {
  if (!(mode & ~FALLOC_FL_KEEP_SIZE) && full(fd, offset, (size_t)length)) return -1;
  int result = REAL(fallocate)(fd, mode, offset, length);
  if (result == 0) { if (mode) put_descriptor(fd, 0); else resized(fd); }
  return result;
}
HOOK(int, posix_fallocate, (int fd, off_t offset, off_t length)) {
  if (full(fd, offset, (size_t)length)) return ENOSPC;
  int result = REAL(posix_fallocate)(fd, offset, length);
  if (result == 0) resized(fd);
  return result;
}
HOOK(ssize_t, sendfile, (int to, int from, off_t *offset, size_t length)) {
  if (copy_full(to, -1, from, offset ? *offset : -1, length)) return -1;
  ssize_t done = REAL(sendfile)(to, from, offset, length);
  copied(to, -1, done);
  return done;
}
#ifdef __GLIBC__
typedef unsigned long ioctl_request;
#else
typedef int ioctl_request;
#endif
HOOK(int, ioctl, (int fd, ioctl_request request, ...)) {
  va_list list;
  va_start(list, request);
  void *argument = va_arg(list, void *);
  va_end(list);
  int result = REAL(ioctl)(fd, request, argument);
  if (result == 0 && ((unsigned int)request == FICLONE || (unsigned int)request == FICLONERANGE) && recording()) put_descriptor(fd, 1);
  return result;
}
HOOK(int, fcntl, (int fd, int command, ...)) {
  va_list list;
  va_start(list, command);
  void *argument = va_arg(list, void *);
  va_end(list);
  locking(fd, command, argument);
  return REAL(fcntl)(fd, command, argument);
}
/* A: everything is on disk. */
static void all_synced(void) {
  if (!recording()) return;
  int saved = errno;
  emit('A', "/", NULL, 0, 0, NULL, 0, 0);
  errno = saved;
}
HOOK(void, sync, (void)) { REAL(sync)(); all_synced(); }
HOOK(int, syncfs, (int fd)) { int result = REAL(syncfs)(fd); if (result == 0) all_synced(); return result; }
/* libuv and Rust reach copy_file_range this way. */
HOOK(long, syscall, (long number, ...)) {
  va_list list;
  va_start(list, number);
  long a = va_arg(list, long), b = va_arg(list, long), c = va_arg(list, long);
  long d = va_arg(list, long), e = va_arg(list, long), f = va_arg(list, long);
  va_end(list);
#ifdef SYS_copy_file_range
  if (number == SYS_copy_file_range) {
    if (copy_full((int)c, d ? (off_t)*(int64_t *)d : -1, (int)a, b ? (off_t)*(int64_t *)b : -1, (size_t)e)) return -1;
    long done = REAL(syscall)(number, a, b, c, d, e, f);
    copied((int)c, d ? (off_t)(*(int64_t *)d - done) : -1, done);
    return done;
  }
#endif
  if (number == SYS_fsync || number == SYS_fdatasync) {
    long result = REAL(syscall)(number, a);
    if (result == 0) synced((int)a);
    return result;
  }
  return REAL(syscall)(number, a, b, c, d, e, f);
}

/*
 * The C library's own buffered output does not go through write() above, so
 * the file is recorded whole when it is flushed or closed. What it wrote before
 * that, when its buffer was full, cannot be refused.
 */
static void stream_opened(FILE *file, const char *mode) {
  if (!file || !strpbrk(mode, "wa")) return;
  opened(fileno(file), O_CREAT | (mode[0] == 'w' ? O_TRUNC : 0));
}
static int writes(FILE *file) {
  int fd = file ? fileno(file) : -1;
  return fd >= 0 && recording() && (fcntl(fd, F_GETFL) & O_ACCMODE) != O_RDONLY ? fd : -1;
}
HOOK(FILE *, fopen, (const char *path, const char *mode)) {
  FILE *file = REAL(fopen)(path, mode);
  stream_opened(file, mode);
  return file;
}
HOOK(int, fflush, (FILE *file)) {
  int to = room ? writes(file) : -1;
  if (to >= 0 && full(to, -1, __fpending(file))) return EOF;
  int result = REAL(fflush)(file);
  int saved = errno, fd = writes(file);
  if (fd >= 0) put_descriptor(fd, 0);
  errno = saved;
  return result;
}
HOOK(int, fclose, (FILE *file)) {
  int saved = errno, fd = writes(file);
  if (fd >= 0 && room && full(fd, -1, __fpending(file))) {
    __fpurge(file);
    REAL(fclose)(file);
    errno = ENOSPC;
    return EOF;
  }
  if (fd >= 0) { REAL(fflush)(file); put_descriptor(fd, 0); }
  errno = saved;
  return REAL(fclose)(file);
}

#ifdef __GLIBC__
/* glibc's second names for the same calls, which programs built with large file support use. */
extern int __open_2(const char *, int);
extern int __open64_2(const char *, int);
extern int __openat_2(int, const char *, int);
extern int __openat64_2(int, const char *, int);
HOOK(int, __open_2, (const char *path, int flags)) { int fd = REAL(__open_2)(path, flags); opened(fd, flags); return fd; }
HOOK(int, __open64_2, (const char *path, int flags)) { int fd = REAL(__open64_2)(path, flags); opened(fd, flags); return fd; }
HOOK(int, __openat_2, (int dirfd, const char *path, int flags)) { int fd = REAL(__openat_2)(dirfd, path, flags); opened(fd, flags); return fd; }
HOOK(int, __openat64_2, (int dirfd, const char *path, int flags)) { int fd = REAL(__openat64_2)(dirfd, path, flags); opened(fd, flags); return fd; }
HOOK(int, open64, (const char *path, int flags, ...)) {
  MODE_ARGUMENT(flags)
  int fd = REAL(open64)(path, flags, mode);
  opened(fd, flags);
  return fd;
}
HOOK(int, openat64, (int dirfd, const char *path, int flags, ...)) {
  MODE_ARGUMENT(flags)
  int fd = REAL(openat64)(dirfd, path, flags, mode);
  opened(fd, flags);
  return fd;
}
HOOK(int, creat64, (const char *path, mode_t mode)) { int fd = REAL(creat64)(path, mode); opened(fd, O_CREAT | O_TRUNC); return fd; }
HOOK(int, mkstemp64, (char *template)) { int fd = REAL(mkstemp64)(template); opened(fd, O_CREAT); return fd; }
HOOK(int, mkstemps64, (char *template, int suffix)) { int fd = REAL(mkstemps64)(template, suffix); opened(fd, O_CREAT); return fd; }
HOOK(int, mkostemp64, (char *template, int flags)) { int fd = REAL(mkostemp64)(template, flags); opened(fd, O_CREAT); return fd; }
HOOK(ssize_t, pwrite64, (int fd, const void *data, size_t length, off64_t offset)) {
  if (full(fd, offset, length)) return -1;
  ssize_t done = REAL(pwrite64)(fd, data, length, offset);
  struct iovec part = { (void *)data, length };
  wrote(fd, offset, &part, 1, done);
  return done;
}
HOOK(ssize_t, pwritev64, (int fd, const struct iovec *parts, int count, off64_t offset)) {
  if (full(fd, offset, total(parts, count))) return -1;
  ssize_t done = REAL(pwritev64)(fd, parts, count, offset);
  wrote(fd, offset, parts, count, done);
  return done;
}
HOOK(int, ftruncate64, (int fd, off64_t length)) { int result = REAL(ftruncate64)(fd, length); if (result == 0) resized(fd); return result; }
HOOK(int, truncate64, (const char *path, off64_t length)) { int result = REAL(truncate64)(path, length); if (result == 0) resized_path(path); return result; }
HOOK(int, fallocate64, (int fd, int mode, off64_t offset, off64_t length)) {
  if (!(mode & ~FALLOC_FL_KEEP_SIZE) && full(fd, offset, (size_t)length)) return -1;
  int result = REAL(fallocate64)(fd, mode, offset, length);
  if (result == 0) { if (mode) put_descriptor(fd, 0); else resized(fd); }
  return result;
}
HOOK(int, posix_fallocate64, (int fd, off64_t offset, off64_t length)) {
  if (full(fd, offset, (size_t)length)) return ENOSPC;
  int result = REAL(posix_fallocate64)(fd, offset, length);
  if (result == 0) resized(fd);
  return result;
}
HOOK(ssize_t, sendfile64, (int to, int from, off64_t *offset, size_t length)) {
  if (copy_full(to, -1, from, offset ? *offset : -1, length)) return -1;
  ssize_t done = REAL(sendfile64)(to, from, offset, length);
  copied(to, -1, done);
  return done;
}
HOOK(FILE *, fopen64, (const char *path, const char *mode)) { FILE *file = REAL(fopen64)(path, mode); stream_opened(file, mode); return file; }
#if __GLIBC_PREREQ(2, 26)
PWRITEV2(pwritev64v2, off64_t)
#endif
#if __GLIBC_PREREQ(2, 27)
HOOK(ssize_t, copy_file_range, (int from, off64_t *from_offset, int to, off64_t *to_offset, size_t length, unsigned int flags)) {
  if (copy_full(to, to_offset ? *to_offset : -1, from, from_offset ? *from_offset : -1, length)) return -1;
  ssize_t done = REAL(copy_file_range)(from, from_offset, to, to_offset, length, flags);
  copied(to, to_offset ? *to_offset - done : -1, done);
  return done;
}
#endif
#if __GLIBC_PREREQ(2, 28)
/* struct flock64 is struct flock on 64-bit systems. */
HOOK(int, fcntl64, (int fd, int command, ...)) {
  va_list list;
  va_start(list, command);
  void *argument = va_arg(list, void *);
  va_end(list);
  if (sizeof(off_t) == 8) locking(fd, command, argument);
  return REAL(fcntl64)(fd, command, argument);
}
HOOK(int, renameat2, (int from_dir, const char *from, int to_dir, const char *to, unsigned int flags)) {
  int result = REAL(renameat2)(from_dir, from, to_dir, to, flags);
  if (result == 0) moved(from_dir, from, to_dir, to, (flags & RENAME_EXCHANGE) != 0);
  return result;
}
#endif
#endif
#endif
