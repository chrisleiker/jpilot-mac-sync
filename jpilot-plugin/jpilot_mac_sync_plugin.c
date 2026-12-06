/*
 * jpilot-mac-sync plugin for J-Pilot
 *
 * J-Pilot owns the Clie's HotSync. This plugin asks the running jpilot-mac-sync daemon
 * (over its Unix control socket) to connect J-Pilot to the Mac's Calendar,
 * Contacts and Reminders when "Sync with Mac" is pressed, and once when J-Pilot
 * opens: first "jpilot-commit" (J-Pilot's records to the Mac), then
 * "jpilot-stage" (the Mac's changes into J-Pilot). With "Also sync with the Mac
 * at every HotSync" ticked, it does the same around each HotSync:
 *
 *   plugin_pre_sync_pre_connect  "jpilot-stage":  the daemon reads the Mac and
 *                                returns the Mac's changes; the plugin applies
 *                                them as J-Pilot desktop edits, then reports
 *                                what it did with "jpilot-staged".
 *   plugin_post_sync             "jpilot-commit": the daemon reads the fresh
 *                                .pdb files and sends the Clie's changes to
 *                                the Mac.
 *
 * The plugin never touches the Mac, and all sync memory lives in the daemon.
 * The Memo Pad is out of scope: only DatebookDB, AddressDB and ToDoDB are
 * accepted. Wire protocol: see README.md (protocol 1).
 *
 * On macOS J-Pilot runs the HotSync in its main process (SYNC_NO_FORK,
 * bug 1924), so the window waits while the daemon works. By design there is
 * no timeout; a daemon that isn't running is reported at once and the
 * HotSync carries on without Mac changes.
 */

#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include <gtk/gtk.h>
#include <json-c/json.h>
#include <pi-dlp.h>

#include "libplugin.h"
#include "utils.h" /* REDRAW, for cb_app_button() */

#define PLUGIN_MAJOR 2
#define PLUGIN_MINOR 0
#define PROTOCOL 1
#define LOG_NAME "jpilot-mac-sync-plugin.log"
#define SETTINGS_NAME "jpilot-mac-sync-plugin.rc"
#define STATUS_LINES 14
#define STARTUP_DELAY_SECONDS 2

/* J-Pilot's own screen refresh (jpilot.c). Exported by the jpilot executable. */
extern int glob_app; /* exported by the jpilot binary: the app on screen */
extern void cb_app_button(GtkWidget *widget, gpointer data);

static GtkWidget *status_label = NULL;
static int sync_at_hotsync = 0; /* off: the Mac is synced from the button and at startup only */

static const char *const handled_dbs[] = { "DatebookDB", "AddressDB", "ToDoDB", NULL };

/* ---------- status log (~/.jpilot/jpilot-mac-sync-plugin.log) ---------- */

static void update_status_label(void)
{
   char path[FILENAME_MAX];
   char *lines[STATUS_LINES] = { 0 };
   char line[1024];
   int count = 0;
   GString *text;
   FILE *f;

   if (!status_label) return;
   jp_get_home_file_name(LOG_NAME, path, sizeof(path));
   f = fopen(path, "r");
   if (f) {
      while (fgets(line, sizeof(line), f)) {
         g_free(lines[count % STATUS_LINES]);
         lines[count % STATUS_LINES] = g_strdup(line);
         count++;
      }
      fclose(f);
   }
   text = g_string_new(count ? "" : "Nothing has happened yet.");
   for (int i = count > STATUS_LINES ? count - STATUS_LINES : 0; i < count; i++) {
      g_string_append(text, lines[i % STATUS_LINES]);
   }
   for (int i = 0; i < STATUS_LINES; i++) g_free(lines[i]);
   gtk_label_set_text(GTK_LABEL(status_label), text->str);
   g_string_free(text, TRUE);
}

/* Logs to J-Pilot's output window and to the plugin's own log file. */
static void note(int level, const char *fmt, ...)
{
   char msg[1024];
   char path[FILENAME_MAX];
   char stamp[32];
   time_t now = time(NULL);
   va_list ap;
   FILE *f;

   va_start(ap, fmt);
   vsnprintf(msg, sizeof(msg), fmt, ap);
   va_end(ap);

   jp_logf(level, "jpilot-mac-sync: %s\n", msg);

   jp_get_home_file_name(LOG_NAME, path, sizeof(path));
   f = fopen(path, "a");
   if (f) {
      strftime(stamp, sizeof(stamp), "%Y-%m-%d %H:%M:%S", localtime(&now));
      fprintf(f, "%s  %s\n", stamp, msg);
      fclose(f);
   }
   update_status_label();
}

/* ---------- daemon control socket ---------- */

/* Same rules as jpilot-mac-sync's src/config.js and src/control.js. */
static void socket_path(char *out, size_t size)
{
   const char *env = getenv("JPILOT_MAC_SYNC_SOCKET");
   const char *dir = getenv("JPILOT_MAC_SYNC_DIR");
   const char *home = getenv("HOME");

   if (env && *env) { snprintf(out, size, "%s", env); return; }
   if (dir && *dir) { snprintf(out, size, "%s/control.sock", dir); return; }
#ifdef __APPLE__
   snprintf(out, size, "%s/Library/Application Support/jpilot-mac-sync/control.sock", home ? home : "");
#else
   snprintf(out, size, "%s/.config/jpilot-mac-sync/control.sock", home ? home : "");
#endif
}

/* One command per connection: send a JSON line, read the reply until the daemon closes. */
static int ask_daemon(const char *request, GString *reply, char *err, size_t errlen)
{
   char path[1024];
   struct sockaddr_un addr;
   const char *p;
   size_t left;
   char buf[8192];
   ssize_t n;
   int fd;

   socket_path(path, sizeof(path));
   memset(&addr, 0, sizeof(addr));
   addr.sun_family = AF_UNIX;
   if (strlen(path) >= sizeof(addr.sun_path)) {
      snprintf(err, errlen, "control socket path is too long: %s", path);
      return -1;
   }
   strcpy(addr.sun_path, path);

   fd = socket(AF_UNIX, SOCK_STREAM, 0);
   if (fd < 0) {
      snprintf(err, errlen, "socket: %s", strerror(errno));
      return -1;
   }
#ifdef SO_NOSIGPIPE
   { int one = 1; setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one)); }
#endif
   if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
      snprintf(err, errlen, "the jpilot-mac-sync daemon isn't running (%s)", strerror(errno));
      close(fd);
      return -1;
   }
   for (int part = 0; part < 2; part++) {
      p = part ? "\n" : request;
      left = strlen(p);
      while (left) {
         n = write(fd, p, left);
         if (n < 0 && errno == EINTR) continue;
         if (n <= 0) {
            snprintf(err, errlen, "sending to the daemon failed (%s)", strerror(errno));
            close(fd);
            return -1;
         }
         p += n;
         left -= (size_t)n;
      }
   }
   /*
    * No timeout, by design: J-Pilot waits for the daemon while it reads the Mac. The reply is
    * one JSON object, so stop as soon as a whole one has arrived instead of relying on the
    * daemon closing the connection.
    */
   for (;;) {
      json_object *whole;
      n = read(fd, buf, sizeof(buf));
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) break;
      g_string_append_len(reply, buf, n);
      whole = json_tokener_parse(reply->str);
      if (whole) {
         json_object_put(whole);
         break;
      }
   }
   close(fd);
   if (n < 0) {
      snprintf(err, errlen, "reading the daemon's reply failed (%s)", strerror(errno));
      return -1;
   }
   return 0;
}

/*
 * Sends request (takes ownership) and returns the reply's "result" (caller puts it),
 * or NULL with err filled in when the daemon is unreachable or answers {"error": ...}.
 */
static json_object *daemon_call(json_object *request, char *err, size_t errlen)
{
   GString *raw = g_string_new(NULL);
   json_object *reply, *field, *result;
   int rc;

   json_object_object_add(request, "protocol", json_object_new_int(PROTOCOL));
   rc = ask_daemon(json_object_to_json_string_ext(request, JSON_C_TO_STRING_PLAIN), raw, err, errlen);
   json_object_put(request);
   if (rc) {
      g_string_free(raw, TRUE);
      return NULL;
   }
   reply = json_tokener_parse(raw->str);
   g_string_free(raw, TRUE);
   if (!reply || !json_object_is_type(reply, json_type_object)) {
      snprintf(err, errlen, "the daemon sent an unreadable reply");
      if (reply) json_object_put(reply);
      return NULL;
   }
   if (json_object_object_get_ex(reply, "error", &field)) {
      snprintf(err, errlen, "%s", json_object_get_string(field));
      json_object_put(reply);
      return NULL;
   }
   result = json_object_object_get_ex(reply, "result", &field) ? json_object_get(field) : json_object_new_object();
   json_object_put(reply);
   return result;
}

static json_object *new_request(const char *cmd, const char *reason)
{
   char dir[FILENAME_MAX];
   json_object *req = json_object_new_object();

   jp_get_home_file_name("", dir, sizeof(dir));
   json_object_object_add(req, "cmd", json_object_new_string(cmd));
   json_object_object_add(req, "dir", json_object_new_string(dir));
   if (reason) json_object_object_add(req, "reason", json_object_new_string(reason));
   return req;
}

static const char *jstr(json_object *o, const char *key)
{
   json_object *v;
   return json_object_object_get_ex(o, key, &v) && json_object_is_type(v, json_type_string) ? json_object_get_string(v) : NULL;
}

static long long jint(json_object *o, const char *key)
{
   json_object *v;
   return json_object_object_get_ex(o, key, &v) ? json_object_get_int64(v) : 0;
}

static int jbool(json_object *o, const char *key)
{
   json_object *v;
   return json_object_object_get_ex(o, key, &v) ? json_object_get_boolean(v) : 0;
}

/* ---------- applying the Mac's changes as J-Pilot desktop edits ---------- */

static int handled_db(const char *db)
{
   for (int i = 0; handled_dbs[i]; i++) {
      if (!strcmp(db, handled_dbs[i])) return 1;
   }
   return 0;
}

static json_object *result_ok(json_object *res, unsigned int unique_id)
{
   json_object_object_add(res, "ok", json_object_new_boolean(1));
   json_object_object_add(res, "uniqueId", json_object_new_int64(unique_id));
   return res;
}

static json_object *result_fail(json_object *res, const char *why)
{
   json_object_object_add(res, "ok", json_object_new_boolean(0));
   json_object_object_add(res, "error", json_object_new_string(why));
   return res;
}

/*
 * The record J-Pilot shows for this ID. Records added on the desktop have temporary IDs that
 * can equal a Clie record's ID, so the daemon says which kind it means ("desktop").
 */
static buf_rec *find_record(GList *records, unsigned int unique_id, int desktop)
{
   for (GList *l = records; l; l = l->next) {
      buf_rec *br = l->data;
      if (!br || br->unique_id != unique_id) continue;
      if (desktop ? br->rt == NEW_PC_REC : (br->rt == PALM_REC || br->rt == REPLACEMENT_PALM_REC)) {
         return br;
      }
   }
   return NULL;
}

/*
 * One change: {"key","op":"new"|"modify"|"delete","db","uniqueId","desktop","category","private","data"}.
 * Modify and delete follow J-Pilot's own pattern (see Expense/expense.c):
 * mark the old record with jp_delete_record(), then write the replacement,
 * keeping the Palm unique ID for records that are already on the Clie.
 */
static json_object *apply_one(json_object *change)
{
   json_object *res = json_object_new_object();
   const char *key = jstr(change, "key");
   const char *op = jstr(change, "op");
   const char *db = jstr(change, "db");
   const char *b64 = jstr(change, "data");
   unsigned int unique_id = (unsigned int)jint(change, "uniqueId");
   unsigned char attrib = (unsigned char)((jint(change, "category") & 0x0F) |
                                          (jbool(change, "private") ? dlpRecAttrSecret : 0));
   guchar *data = NULL;
   gsize len = 0;
   char why[256];

   json_object_object_add(res, "key", json_object_new_string(key ? key : ""));
   if (!key || !op || !db) return result_fail(res, "change is missing key, op or db");
   if (!handled_db(db)) return result_fail(res, "database is not handled by this plugin");
   if (b64 && *b64) data = g_base64_decode(b64, &len);

   if (!strcmp(op, "new")) {
      buf_rec br = { 0 };
      if (!data || !len) {
         result_fail(res, "new record has no data");
      } else {
         br.rt = NEW_PC_REC;
         br.unique_id = 0; /* jp_pc_write assigns a temporary desktop ID */
         br.attrib = attrib;
         br.buf = data;
         br.size = (int)len;
         if (jp_pc_write(db, &br)) result_fail(res, "J-Pilot could not write the record");
         else result_ok(res, br.unique_id);
      }
   } else if (!strcmp(op, "modify") || !strcmp(op, "delete")) {
      GList *records = NULL;
      buf_rec *found;

      if (jp_read_DB_files(db, &records) < 0) {
         result_fail(res, "J-Pilot could not read the database");
      } else if (!(found = find_record(records, unique_id, jbool(change, "desktop")))) {
         snprintf(why, sizeof(why), "record %u is not in J-Pilot", unique_id);
         result_fail(res, why);
      } else if (!strcmp(op, "delete")) {
         if (jp_delete_record(db, found, DELETE_FLAG)) result_fail(res, "J-Pilot could not delete the record");
         else result_ok(res, unique_id);
      } else if (!data || !len) {
         result_fail(res, "changed record has no data");
      } else {
         PCRecType was = found->rt;
         buf_rec br = { 0 };

         if (jp_delete_record(db, found, MODIFY_FLAG)) {
            result_fail(res, "J-Pilot could not replace the record");
         } else {
            br.attrib = attrib;
            br.buf = data;
            br.size = (int)len;
            if (was == NEW_PC_REC) {
               br.rt = NEW_PC_REC; /* not on the Clie yet: gets a new temporary ID */
               br.unique_id = 0;
            } else {
               br.rt = REPLACEMENT_PALM_REC; /* keeps the Clie's unique ID */
               br.unique_id = unique_id;
            }
            if (jp_pc_write(db, &br)) result_fail(res, "J-Pilot could not write the record");
            else result_ok(res, br.unique_id);
         }
      }
      jp_free_DB_records(&records);
   } else {
      result_fail(res, "unknown op");
   }
   g_free(data);
   return res;
}

/* ---------- stage (before the HotSync) and commit (after it) ---------- */

static void run_stage(const char *reason)
{
   char err[512] = "";
   json_object *result, *changes, *applied, *ack, *report;
   size_t count;
   int ok = 0, failed = 0;

   note(JP_LOG_INFO, "Asking jpilot-mac-sync for the Mac's changes (%s)...", reason);
   result = daemon_call(new_request("jpilot-stage", reason), err, sizeof(err));
   if (!result) {
      note(JP_LOG_WARN, "No Mac changes staged: %s", err);
      return;
   }
   if (!json_object_object_get_ex(result, "changes", &changes) || !json_object_is_type(changes, json_type_array)) {
      note(JP_LOG_WARN, "No Mac changes staged: the daemon's reply has no list of changes");
      json_object_put(result);
      return;
   }

   count = json_object_array_length(changes);
   applied = json_object_new_array();
   for (size_t i = 0; i < count; i++) {
      json_object *res = apply_one(json_object_array_get_idx(changes, i));
      if (jbool(res, "ok")) {
         ok++;
      } else {
         failed++;
         note(JP_LOG_WARN, "Change %s not applied: %s", jstr(res, "key") ? jstr(res, "key") : "?",
              jstr(res, "error") ? jstr(res, "error") : "unknown error");
      }
      json_object_array_add(applied, res);
   }
   json_object_put(result);

   /* Always report back, so the daemon can record each record's (temporary) ID. */
   report = new_request("jpilot-staged", reason);
   json_object_object_add(report, "applied", applied);
   ack = daemon_call(report, err, sizeof(err));
   if (!ack) note(JP_LOG_WARN, "jpilot-mac-sync did not accept the results: %s", err);
   else json_object_put(ack);

   if (failed) note(JP_LOG_WARN, "%d Mac change(s) staged, %d failed.", ok, failed);
   else note(JP_LOG_INFO, "%d Mac change(s) staged.", ok);
}

static void run_commit(const char *reason)
{
   char err[512] = "";
   json_object *result;
   const char *summary;

   note(JP_LOG_INFO, "Sending the Clie's changes to the Mac (%s)...", reason);
   result = daemon_call(new_request("jpilot-commit", reason), err, sizeof(err));
   if (!result) {
      note(JP_LOG_WARN, "Clie changes not sent to the Mac: %s", err);
      return;
   }
   summary = jstr(result, "summary");
   note(JP_LOG_INFO, "%s", summary ? summary : "Done.");
   json_object_put(result);
}

/*
 * Both directions, the order that keeps both sides' edits: first send the Mac what J-Pilot
 * holds now (the Clie as of its last HotSync, plus edits made in J-Pilot), then bring the
 * Mac's changes into J-Pilot. They reach the Clie at the next HotSync.
 */
static void run_full_sync(const char *reason)
{
   run_commit(reason);
   run_stage(reason);
}

/* J-Pilot's views read the database when they are drawn; redraw once the sync is done.
   J-Pilot's REDRAW only rebuilds its own apps: on a plugin's page (this one included) or
   before any app is shown it tears the page down and leaves the window blank. So redraw
   only when Date Book, Address or To Do is showing; otherwise refresh this page's log. */
static gboolean redraw_idle(gpointer data)
{
   if (glob_app == DATEBOOK || glob_app == ADDRESS || glob_app == TODO || glob_app == MEMO)
      cb_app_button(NULL, GINT_TO_POINTER(REDRAW));
   else
      update_status_label();
   return G_SOURCE_REMOVE;
}

/* ---------- settings (~/.jpilot/jpilot-mac-sync-plugin.rc) ---------- */

static void load_settings(void)
{
   char path[FILENAME_MAX];
   char line[256];
   FILE *f;

   jp_get_home_file_name(SETTINGS_NAME, path, sizeof(path));
   f = fopen(path, "r");
   if (!f) return;
   while (fgets(line, sizeof(line), f)) {
      int v;
      if (sscanf(line, "sync_at_hotsync %d", &v) == 1) sync_at_hotsync = v ? 1 : 0;
   }
   fclose(f);
}

static void save_settings(void)
{
   char path[FILENAME_MAX];
   FILE *f;

   jp_get_home_file_name(SETTINGS_NAME, path, sizeof(path));
   f = fopen(path, "w");
   if (!f) {
      note(JP_LOG_WARN, "Could not save the setting to %s", path);
      return;
   }
   fprintf(f, "sync_at_hotsync %d\n", sync_at_hotsync);
   fclose(f);
}

static void check_daemon(void)
{
   char err[512] = "";
   json_object *result = daemon_call(new_request("status", NULL), err, sizeof(err));

   if (result) {
      note(JP_LOG_INFO, "The jpilot-mac-sync daemon is running.");
      json_object_put(result);
   } else {
      note(JP_LOG_WARN, "jpilot-mac-sync daemon: %s", err);
   }
}

/* ---------- J-Pilot plugin API ---------- */

void plugin_version(int *major_version, int *minor_version)
{
   *major_version = PLUGIN_MAJOR;
   *minor_version = PLUGIN_MINOR;
}

int plugin_get_name(char *name, int len)
{
   snprintf(name, (size_t)len, "Mac Sync %d.%d", PLUGIN_MAJOR, PLUGIN_MINOR);
   return EXIT_SUCCESS;
}

int plugin_get_menu_name(char *name, int len)
{
   snprintf(name, (size_t)len, "Mac Sync");
   return EXIT_SUCCESS;
}

int plugin_get_help_name(char *name, int len)
{
   snprintf(name, (size_t)len, "About Mac Sync");
   return EXIT_SUCCESS;
}

int plugin_help(char **text, int *width, int *height)
{
   *text = strdup(
      "J-Pilot Mac Sync plugin\n\n"
      "Sync with Mac (Plugins > Mac Sync) sends what J-Pilot holds to the\n"
      "Mac's Calendar, Contacts and Reminders, then brings the Mac's changes\n"
      "into J-Pilot. They reach the Clie at the next HotSync. It also runs\n"
      "once each time J-Pilot opens.\n\n"
      "A HotSync only syncs the Clie with J-Pilot, unless \"Also sync with\n"
      "the Mac at every HotSync\" is ticked.\n\n"
      "The Memo Pad is not synced with the Mac.\n"
      "Activity is logged to ~/.jpilot/" LOG_NAME ".");
   *width = 0;
   *height = 0;
   return EXIT_SUCCESS;
}

/* Once J-Pilot's window is up: so nothing waits on someone remembering to press the button. */
static gboolean startup_sync(gpointer data)
{
   run_full_sync("J-Pilot started");
   g_idle_add(redraw_idle, NULL);
   return G_SOURCE_REMOVE;
}

int plugin_startup(jp_startup_info *info)
{
   jp_init();
   load_settings();
   g_timeout_add_seconds(STARTUP_DELAY_SECONDS, startup_sync, NULL);
   return EXIT_SUCCESS;
}

int plugin_pre_sync_pre_connect(void)
{
   if (sync_at_hotsync) run_stage("HotSync");
   return EXIT_SUCCESS; /* never stop the HotSync */
}

int plugin_post_sync(void)
{
   if (sync_at_hotsync) run_commit("HotSync");
   return EXIT_SUCCESS;
}

static void cb_sync_now(GtkWidget *widget, gpointer data)
{
   run_full_sync("Sync with Mac");
   g_idle_add(redraw_idle, NULL); /* after this handler returns */
}

static void cb_check(GtkWidget *widget, gpointer data)
{
   check_daemon();
}

static void cb_hotsync_toggled(GtkToggleButton *button, gpointer data)
{
   sync_at_hotsync = gtk_toggle_button_get_active(button) ? 1 : 0;
   save_settings();
   note(JP_LOG_INFO, sync_at_hotsync ? "The Mac will also be synced at every HotSync." : "HotSyncs no longer sync the Mac; use Sync with Mac.");
}

int plugin_gui(GtkWidget *vbox, GtkWidget *hbox, unsigned int unique_id)
{
   GtkWidget *box, *title, *intro, *buttons, *button, *toggle, *scroll;

   box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 8);
   gtk_container_set_border_width(GTK_CONTAINER(box), 12);

   title = gtk_label_new(NULL);
   gtk_label_set_markup(GTK_LABEL(title), "<b>J-Pilot Mac Sync</b>");
   gtk_label_set_xalign(GTK_LABEL(title), 0.0);
   gtk_box_pack_start(GTK_BOX(box), title, FALSE, FALSE, 0);

   intro = gtk_label_new(
      "Sync with Mac sends what J-Pilot holds to the Mac's Calendar, Contacts and Reminders, "
      "then brings the Mac's changes into J-Pilot; they reach the Clie at the next HotSync. "
      "It also runs once each time J-Pilot opens. The window waits while the Mac is read.");
   gtk_label_set_line_wrap(GTK_LABEL(intro), TRUE);
   gtk_label_set_xalign(GTK_LABEL(intro), 0.0);
   gtk_box_pack_start(GTK_BOX(box), intro, FALSE, FALSE, 0);

   buttons = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
   button = gtk_button_new_with_label("Sync with Mac");
   g_signal_connect(G_OBJECT(button), "clicked", G_CALLBACK(cb_sync_now), NULL);
   gtk_box_pack_start(GTK_BOX(buttons), button, FALSE, FALSE, 0);
   button = gtk_button_new_with_label("Check the daemon");
   g_signal_connect(G_OBJECT(button), "clicked", G_CALLBACK(cb_check), NULL);
   gtk_box_pack_start(GTK_BOX(buttons), button, FALSE, FALSE, 0);
   gtk_box_pack_start(GTK_BOX(box), buttons, FALSE, FALSE, 0);

   toggle = gtk_check_button_new_with_label("Also sync with the Mac at every HotSync");
   gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(toggle), sync_at_hotsync);
   g_signal_connect(G_OBJECT(toggle), "toggled", G_CALLBACK(cb_hotsync_toggled), NULL);
   gtk_box_pack_start(GTK_BOX(box), toggle, FALSE, FALSE, 0);

   scroll = gtk_scrolled_window_new(NULL, NULL);
   gtk_widget_set_vexpand(scroll, TRUE);
   status_label = gtk_label_new("");
   gtk_label_set_selectable(GTK_LABEL(status_label), TRUE);
   gtk_label_set_xalign(GTK_LABEL(status_label), 0.0);
   gtk_label_set_yalign(GTK_LABEL(status_label), 0.0);
   gtk_container_add(GTK_CONTAINER(scroll), status_label);
   gtk_box_pack_start(GTK_BOX(box), scroll, TRUE, TRUE, 0);

   gtk_box_pack_start(GTK_BOX(hbox), box, TRUE, TRUE, 0);
   /* J-Pilot creates hbox hidden and leaves showing it to the plugin. */
   gtk_widget_show_all(hbox);
   update_status_label();
   return EXIT_SUCCESS;
}

int plugin_gui_cleanup(void)
{
   status_label = NULL;
   return EXIT_SUCCESS;
}

int plugin_exit_cleanup(void)
{
   status_label = NULL;
   return EXIT_SUCCESS;
}
