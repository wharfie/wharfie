/*
 * Synthetic native application used by the packaging tests. One binary serves
 * the ordinary command, durable argument mapping and named activities.
 */
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef VARIANT
#define VARIANT "one"
#endif

static volatile sig_atomic_t signals;

static void count_signal(int number) {
  (void)number;
  signals += 1;
}

static void write_string(FILE *out, const char *text) {
  fputc('"', out);
  for (const unsigned char *at = (const unsigned char *)text; *at; at++) {
    if (*at == '"' || *at == '\\') fprintf(out, "\\%c", *at);
    else if (*at < 0x20) fprintf(out, "\\u%04x", *at);
    else fputc(*at, out);
  }
  fputc('"', out);
}

static void write_context(FILE *out, int argc, char **argv) {
  char directory[4096];
  const char *mode = getenv("WHARFIE_NATIVE_MODE");
  fputs("{\"variant\":\"" VARIANT "\",\"args\":[", out);
  for (int index = 1; index < argc; index++) {
    if (index > 1) fputc(',', out);
    write_string(out, argv[index]);
  }
  fputs("],\"cwd\":", out);
  write_string(out, getcwd(directory, sizeof directory) ? directory : "");
  fputs(",\"mode\":", out);
  if (mode) write_string(out, mode);
  else fputs("null", out);
  fputc('}', out);
}

static int run_mapper(int argc, char **argv) {
  const char *kind = argc > 1 ? argv[1] : "";
  if (!strcmp(kind, "map-usage")) {
    fputs("usage: program <name>\n", stderr);
    return 64;
  }
  if (!strcmp(kind, "map-duplicate")) return puts("{\"a\":1,\"a\":2}") < 0;
  if (!strcmp(kind, "map-two")) return puts("{}{}") < 0;
  if (!strcmp(kind, "map-empty")) return 0;
  if (!strcmp(kind, "map-crash")) raise(SIGKILL);
  if (!strcmp(kind, "map-flood")) {
    for (;;) puts("0123456789012345678901234567890123456789");
  }
  write_context(stdout, argc, argv);
  return 0;
}

static char frame[1048577];

/* Read one length-prefixed host frame into `frame`. */
static int read_frame(void) {
  unsigned char header[4];
  if (fread(header, 1, 4, stdin) != 4) return 0;
  uint32_t size = (uint32_t)header[0] << 24 | (uint32_t)header[1] << 16 |
                  (uint32_t)header[2] << 8 | header[3];
  if (!size || size >= sizeof frame) return 0;
  if (fread(frame, 1, size, stdin) != size) return 0;
  frame[size] = 0;
  return 1;
}

static void write_frame(const char *attempt, int sequence, const char *body) {
  char text[4096];
  int length = snprintf(text, sizeof text,
                        "{\"protocol\":\"wharfie.activity\","
                        "\"protocolVersion\":1,\"attemptId\":\"%s\","
                        "\"sequence\":%d,%s}",
                        attempt, sequence, body);
  unsigned char header[4] = {(unsigned char)(length >> 24),
                             (unsigned char)(length >> 16),
                             (unsigned char)(length >> 8),
                             (unsigned char)length};
  fwrite(header, 1, 4, stdout);
  fwrite(text, 1, (size_t)length, stdout);
  fflush(stdout);
}

/* Record that this attempt started, and which process ran it. */
static void mark(const char *path) {
  FILE *file = fopen(path, "a");
  if (!file) return;
  fprintf(file, "%d\n", (int)getpid());
  fclose(file);
}

/*
 * Run one Activity Protocol attempt. The workflow input {"args":[kind, path]}
 * selects a failure, a crash or a wait for cancellation. Any other input
 * completes with one log.
 */
static int run_activity(void) {
  char attempt[600] = "";
  char activity[80] = "";
  char kind[40] = "";
  char path[2048] = "";
  char body[512];
  if (!read_frame()) return 70;
  const char *id = strstr(frame, "\"attemptId\":\"");
  const char *name = strstr(frame, "\"activityId\":\"");
  const char *args = strstr(frame, "\"args\":[\"");
  if (!id || !name) return 71;
  sscanf(id + 13, "%599[^\"]", attempt);
  sscanf(name + 14, "%79[^\"]", activity);
  if (args) sscanf(args + 9, "%39[^\"]\",\"%2047[^\"]", kind, path);
  if (*path) mark(path);

  if (!strcmp(kind, "activity-crash")) raise(SIGKILL);
  if (!strcmp(kind, "activity-fail")) {
    write_frame(attempt, 1,
                "\"type\":\"failed\",\"error\":{\"code\":\"missing-name\","
                "\"name\":\"InputError\",\"message\":\"A name is required.\","
                "\"details\":{}}");
    return 0;
  }
  if (!strcmp(kind, "activity-wait")) {
    if (!read_frame() || !strstr(frame, "\"type\":\"cancel\"")) return 72;
    write_frame(attempt, 1,
                "\"type\":\"cancelled\",\"error\":{\"code\":\"stopped\","
                "\"name\":\"Stopped\",\"message\":\"Stopped as asked.\","
                "\"details\":{}}");
    return 0;
  }
  write_frame(attempt, 1,
              "\"type\":\"log\",\"level\":\"info\",\"message\":\"Working\","
              "\"fields\":{}");
  snprintf(body, sizeof body,
           "\"type\":\"completed\",\"result\":{\"variant\":\"" VARIANT
           "\",\"activity\":\"%s\"}",
           activity);
  write_frame(attempt, 2, body);
  return 0;
}

static int run_command(int argc, char **argv) {
  const char *kind = argc > 1 ? argv[1] : "";
  if (!strcmp(kind, "exit") && argc == 3) return atoi(argv[2]);
  if (!strcmp(kind, "raise") && argc == 3) {
    signal(atoi(argv[2]), SIG_DFL);
    raise(atoi(argv[2]));
    return 1;
  }
  if (!strcmp(kind, "cat")) {
    int byte;
    while ((byte = getchar()) != EOF) putchar(byte);
    fputs("done\n", stderr);
    return 0;
  }
  if (!strcmp(kind, "wait")) {
    /* Report how many signals arrive in the moment after the first. */
    signal(SIGINT, count_signal);
    signal(SIGTERM, count_signal);
    puts("ready");
    fflush(stdout);
    while (!signals) usleep(10000);
    for (int index = 0; index < 30; index++) usleep(10000);
    printf("signals %d\n", (int)signals);
    return 7;
  }
  if (!strcmp(kind, "sleep")) {
    puts("ready");
    fflush(stdout);
    for (;;) pause();
  }
  write_context(stdout, argc, argv);
  putchar('\n');
  return 0;
}

int main(int argc, char **argv) {
  const char *mode = getenv("WHARFIE_NATIVE_MODE");
  if (mode && !strcmp(mode, "map")) return run_mapper(argc, argv);
  if (mode && !strcmp(mode, "activity")) return run_activity();
  return run_command(argc, argv);
}
