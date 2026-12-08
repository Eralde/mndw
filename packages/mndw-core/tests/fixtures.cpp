#include <dirent.h>

#include <cstdio>
#include <cstdlib>
#include <deque>
#include <fstream>
#include <iterator>
#include <string>
#include <utility>
#include <vector>

#include <yyjson.h>

namespace {
[[noreturn]] void malformed(const std::string &path, const char *what, const char *key) {
  std::fprintf(stderr, "fixture %s: a frame has no %s %s\n", path.c_str(), what, key);
  std::exit(2);
}

std::string string_at(yyjson_val *object, const char *key, const std::string &path) {
  yyjson_val *value = yyjson_obj_get(object, key);
  if (!yyjson_is_str(value) || yyjson_get_len(value) == 0) { malformed(path, "string", key); }
  return std::string(yyjson_get_str(value), yyjson_get_len(value));
}

size_t count_at(yyjson_val *object, const char *key, const std::string &path) {
  yyjson_val *value = yyjson_obj_get(object, key);
  if (!yyjson_is_uint(value)) { malformed(path, "integer", key); }
  return static_cast<size_t>(yyjson_get_uint(value));
}
}  // namespace

extern "C" {
struct frame {
  int from_host;
  const unsigned char *bytes;
  size_t len;
  unsigned char repeat_byte;
  size_t repeat_count;
};

// A fixture is read once: a second lookup allocates nothing, so the replay's allocation sweep fails only the core's.
const struct frame *fixture_frames(const char *name) {
  static std::deque<std::pair<std::string, std::vector<frame>>> tables;
  for (const auto &table : tables) {
    if (table.first == name) { return table.second.data(); }
  }
  const char *directory = std::getenv("MNDW_FIXTURE_DIR");
  if (directory == nullptr) {
    std::fprintf(stderr, "MNDW_FIXTURE_DIR is not set\n");
    std::exit(2);
  }
  const std::string path = std::string(directory) + "/" + name + ".json";
  std::ifstream file(path, std::ios::binary);
  const std::string text((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
  yyjson_doc *fixture = file ? yyjson_read(text.data(), text.size(), YYJSON_READ_NOFLAG) : nullptr;
  yyjson_val *items = yyjson_obj_get(yyjson_doc_get_root(fixture), "frames");
  if (!yyjson_is_arr(items)) {
    std::fprintf(stderr, "cannot read fixture %s\n", path.c_str());
    std::exit(2);
  }

  static std::deque<std::string> storage;
  std::vector<frame> &frames = tables.emplace_back(name, std::vector<frame>()).second;
  size_t index = 0;
  size_t count = 0;
  yyjson_val *item = nullptr;
  yyjson_arr_foreach(items, index, count, item) {
    yyjson_val *repeat = yyjson_obj_get(item, "payloadRepeat");
    const std::string hex = string_at(item, repeat != nullptr ? "hexPrefix" : "hex", path);
    std::string &bytes = storage.emplace_back();
    bytes.reserve(hex.size() / 2);
    for (size_t at = 0; at + 1 < hex.size(); at += 2) {
      bytes.push_back(char(std::stoi(hex.substr(at, 2), nullptr, 16)));
    }

    frame entry{string_at(item, "from", path) == "host", reinterpret_cast<const unsigned char *>(bytes.data()),
                bytes.size(), 0, 0};
    if (repeat != nullptr) {
      entry.repeat_byte = static_cast<unsigned char>(string_at(repeat, "byte", path)[0]);
      entry.repeat_count = count_at(repeat, "count", path);
    }
    frames.push_back(entry);
  }
  yyjson_doc_free(fixture);
  return frames.data();
}

const char *const *fixture_names(size_t *count) {
  const char *directory = std::getenv("MNDW_FIXTURE_DIR");
  if (directory == nullptr || count == nullptr) {
    std::fprintf(stderr, "MNDW_FIXTURE_DIR or fixture count is missing\n");
    std::exit(2);
  }
  DIR *dir = opendir(directory);
  if (dir == nullptr) {
    std::perror(directory);
    std::exit(2);
  }

  static std::deque<std::string> storage;
  static std::vector<const char *> names;
  if (names.empty()) {
    while (dirent *entry = readdir(dir)) {
      const std::string file = entry->d_name;
      if (file.size() > 5 && file.compare(file.size() - 5, 5, ".json") == 0) {
        storage.push_back(file.substr(0, file.size() - 5));
      }
    }
    for (const std::string &name : storage) {
      names.push_back(name.c_str());
    }
  }
  closedir(dir);
  *count = names.size();
  return names.data();
}
}
