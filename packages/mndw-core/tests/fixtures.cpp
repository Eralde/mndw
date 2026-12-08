#include <dirent.h>

#include <cstdio>
#include <cstdlib>
#include <deque>
#include <fstream>
#include <string>
#include <vector>

#include "nlohmann/json.hpp"

extern "C" {
struct frame {
  int from_host;
  const unsigned char *bytes;
  size_t len;
  unsigned char repeat_byte;
  size_t repeat_count;
};

const struct frame *fixture_frames(const char *name) {
  const char *directory = std::getenv("MNDW_FIXTURE_DIR");
  if (directory == nullptr) {
    std::fprintf(stderr, "MNDW_FIXTURE_DIR is not set\n");
    std::exit(2);
  }
  const std::string path = std::string(directory) + "/" + name + ".json";
  std::ifstream file(path);
  const nlohmann::json fixture = nlohmann::json::parse(file, nullptr, false);
  if (!file || !fixture.is_object() || !fixture.contains("frames") || !fixture["frames"].is_array()) {
    std::fprintf(stderr, "cannot read fixture %s\n", path.c_str());
    std::exit(2);
  }

  static std::deque<std::vector<frame>> tables;
  static std::deque<std::string> storage;
  std::vector<frame> &frames = tables.emplace_back();
  for (const auto &item : fixture["frames"]) {
    const bool repeat = item.contains("payloadRepeat");
    const std::string hex = item[repeat ? "hexPrefix" : "hex"];
    std::string &bytes = storage.emplace_back();
    bytes.reserve(hex.size() / 2);
    for (size_t at = 0; at + 1 < hex.size(); at += 2) {
      bytes.push_back(char(std::stoi(hex.substr(at, 2), nullptr, 16)));
    }

    frame entry{item["from"] == "host", reinterpret_cast<const unsigned char *>(bytes.data()), bytes.size(), 0, 0};
    if (repeat) {
      entry.repeat_byte = static_cast<unsigned char>(item["payloadRepeat"]["byte"].get<std::string>()[0]);
      entry.repeat_count = item["payloadRepeat"]["count"].get<size_t>();
    }
    frames.push_back(entry);
  }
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
