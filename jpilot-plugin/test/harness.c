/*
 * Test harness: runs the plugin's daemon logic outside J-Pilot, with the jp_*
 * functions replaced by stubs that print what J-Pilot would have been asked to do.
 *
 *   ./harness check            ask the daemon for "status"
 *   ./harness stage            run the pre-HotSync stage step
 *   ./harness commit           run the post-HotSync commit step
 *
 * The stub database holds one synced record, uniqueId 42, in every database.
 * Set JPILOT_MAC_SYNC_SOCKET to point at a mock daemon. JP_HOME sets the log folder.
 */
#include "../jpilot_mac_sync_plugin.c"

static unsigned int next_temp_id = 9000001;
static buf_rec stub_record;

int jp_logf(int level, const char *format, ...)
{
   va_list ap;
   va_start(ap, format);
   fputs(level >= JP_LOG_WARN ? "[jp WARN] " : "[jp] ", stdout);
   vprintf(format, ap);
   va_end(ap);
   return 0;
}

void jp_init(void) {}

int glob_app = 100; /* stub: Date Book on screen */
void cb_app_button(GtkWidget *widget, gpointer data) { printf("[stub] J-Pilot redraw\n"); }

int jp_get_home_file_name(const char *file, char *full_name, int max_size)
{
   const char *home = getenv("JP_HOME");
   snprintf(full_name, (size_t)max_size, "%s/%s", home ? home : "/tmp", file);
   return EXIT_SUCCESS;
}

int jp_pc_write(const char *DB_name, buf_rec *br)
{
   if (br->unique_id == 0) br->unique_id = next_temp_id++;
   printf("[stub] jp_pc_write %s rt=%d id=%u attrib=0x%02x size=%d\n", DB_name, (int)br->rt, br->unique_id, br->attrib, br->size);
   return EXIT_SUCCESS;
}

int jp_read_DB_files(const char *DB_name, GList **records)
{
   static unsigned char payload[4] = { 1, 2, 3, 4 };
   stub_record.rt = PALM_REC;
   stub_record.unique_id = 42;
   stub_record.buf = payload;
   stub_record.size = 4;
   *records = g_list_append(NULL, &stub_record);
   return 1;
}

int jp_free_DB_records(GList **records)
{
   g_list_free(*records);
   *records = NULL;
   return EXIT_SUCCESS;
}

int jp_delete_record(const char *DB_name, buf_rec *br, int flag)
{
   printf("[stub] jp_delete_record %s id=%u flag=%s\n", DB_name, br->unique_id, flag == MODIFY_FLAG ? "MODIFY" : flag == DELETE_FLAG ? "DELETE" : "?");
   return EXIT_SUCCESS;
}

int main(int argc, char **argv)
{
   const char *what = argc > 1 ? argv[1] : "check";
   if (!strcmp(what, "check")) check_daemon();
   else if (!strcmp(what, "stage")) run_stage("test");
   else if (!strcmp(what, "commit")) run_commit("test");
   else if (!strcmp(what, "sync")) run_full_sync("test");
   else { fprintf(stderr, "usage: harness check|stage|commit|sync\n"); return 2; }
   return 0;
}
