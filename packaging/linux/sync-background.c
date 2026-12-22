/* Request user-controlled Flatpak autostart and wait for the portal's actual response. */
#include <gio/gio.h>
#include <stdio.h>
#include <string.h>

#define PORTAL "org.freedesktop.portal.Desktop"
#define DESKTOP "/org/freedesktop/portal/desktop"

typedef struct {
    GMainLoop *loop;
    gboolean allowed;
    gboolean enable;
} Result;

static void response(GDBusConnection *bus, const gchar *sender, const gchar *object,
                     const gchar *iface, const gchar *signal, GVariant *args, gpointer data)
{
    Result *result = data;
    guint status;
    GVariant *options;
    gboolean granted = FALSE;
    g_variant_get(args, "(u@a{sv})", &status, &options);
    g_variant_lookup(options, "autostart", "b", &granted);
    result->allowed = status == 0 && (result->enable == granted);
    g_variant_unref(options);
    g_main_loop_quit(result->loop);
}

static gboolean timed_out(gpointer data)
{
    g_main_loop_quit(((Result *) data)->loop);
    return G_SOURCE_REMOVE;
}

int main(int argc, char **argv)
{
    if (argc != 3 || (strcmp(argv[1], "on") && strcmp(argv[1], "off")))
        return 2;
    GError *err = NULL;
    GDBusConnection *bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, &err);
    if (!bus) return 3;
    Result result = {g_main_loop_new(NULL, FALSE), FALSE, !strcmp(argv[1], "on")};
    gchar *token = g_strdup_printf("pdfnoter%u", g_random_int());
    gchar *unique = g_strdup(g_dbus_connection_get_unique_name(bus) + 1);
    g_strdelimit(unique, ".", '_');
    gchar *path = g_strdup_printf(DESKTOP "/request/%s/%s", unique, token);
    guint subscription = g_dbus_connection_signal_subscribe(bus, PORTAL,
        "org.freedesktop.portal.Request", "Response", path, NULL, G_DBUS_SIGNAL_FLAGS_NONE,
        response, &result, NULL);
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(token));
    g_variant_builder_add(&options, "{sv}", "reason",
        g_variant_new_string("Keep PDF Noter note synchronization available after the reader closes."));
    g_variant_builder_add(&options, "{sv}", "autostart", g_variant_new_boolean(result.enable));
    const char *command[] = {"PDFNoterSync", "--data-dir", argv[2], NULL};
    g_variant_builder_add(&options, "{sv}", "commandline", g_variant_new_strv(command, -1));
    GVariant *request = g_dbus_connection_call_sync(bus, PORTAL, DESKTOP,
        "org.freedesktop.portal.Background", "RequestBackground",
        g_variant_new("(sa{sv})", "", &options), G_VARIANT_TYPE("(o)"),
        G_DBUS_CALL_FLAGS_NONE, 5000, NULL, &err);
    if (request) {
        const char *returned;
        g_variant_get(request, "(&o)", &returned);
        if (!strcmp(path, returned)) {
            g_timeout_add_seconds(120, timed_out, &result);
            g_main_loop_run(result.loop);
        }
        g_variant_unref(request);
    }
    g_clear_error(&err);
    g_dbus_connection_signal_unsubscribe(bus, subscription);
    g_main_loop_unref(result.loop);
    g_object_unref(bus);
    g_free(token);
    g_free(unique);
    g_free(path);
    return result.allowed ? 0 : 1;
}
