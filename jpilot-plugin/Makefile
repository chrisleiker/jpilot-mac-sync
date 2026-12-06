# Builds the jpilot-mac-sync plugin for J-Pilot as a loadable bundle (macOS) or shared object.
#
#   make                      build libjpilot_mac_sync.so
#   make install              copy it into J-Pilot's plugin folder
#
# JPILOT_SRC must point at a configured J-Pilot 2.1 source tree (it needs config.h and
# libplugin.h), for example a clone of https://github.com/juddmon/jpilot after ./configure.
# The jp_* functions are resolved from J-Pilot itself at load time.

ifeq ($(JPILOT_SRC),)
  $(error Set JPILOT_SRC to a configured J-Pilot source tree, e.g. make JPILOT_SRC=~/src/jpilot)
endif
PREFIX     ?= $(HOME)/.local
PLUGIN_DIR ?= $(PREFIX)/lib/jpilot/plugins
PKG_CONFIG_PATH := $(PREFIX)/lib/pkgconfig:/opt/homebrew/lib/pkgconfig:$(PKG_CONFIG_PATH)
export PKG_CONFIG_PATH

CC      ?= cc
CFLAGS  ?= -O2 -g -Wall -Wextra -Wno-unused-parameter
CFLAGS  += -std=gnu11 -fPIC -I$(JPILOT_SRC) -I$(PREFIX)/include $(shell pkg-config --cflags gtk+-3.0 json-c)
LIBS    := $(shell pkg-config --libs json-c glib-2.0)

UNAME := $(shell uname -s)
ifeq ($(UNAME),Darwin)
  LDFLAGS += -bundle -Wl,-undefined -Wl,dynamic_lookup -Wl,-no_fixup_chains
else
  LDFLAGS += -shared
endif

TARGET = libjpilot_mac_sync.so

all: $(TARGET)

$(TARGET): jpilot_mac_sync_plugin.c Makefile
	$(CC) $(CFLAGS) -o $@ jpilot_mac_sync_plugin.c $(LDFLAGS) $(LIBS)

install: $(TARGET)
	mkdir -p $(PLUGIN_DIR)
	cp $(TARGET) $(PLUGIN_DIR)/$(TARGET)

uninstall:
	rm -f $(PLUGIN_DIR)/$(TARGET)

clean:
	rm -f $(TARGET)
	rm -rf $(TARGET).dSYM

.PHONY: all install uninstall clean
