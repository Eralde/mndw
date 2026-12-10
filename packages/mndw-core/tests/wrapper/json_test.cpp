#include "check.hpp"

#include <mndw_json.hpp>

#include <cstdint>
#include <string>
#include <vector>

void json_test() {
  using namespace mndw::json;
  wrapper_test::suite = "json";

  Doc doc = Doc::parse(
      R"({"null":null,"bool":true,"negative":-4,"positive":30,"float":30.0,"fraction":2.5,"text":"hello","array":[1,"two"],"object":{"value":7}})");
  CHECK(doc.ok());
  const Value root = doc.root();
  CHECK(root.exists());
  CHECK(root.is_object());
  CHECK(root.size() == 9);
  CHECK(root["null"].is_null());
  CHECK(root["bool"].is_bool());
  CHECK(root["bool"].boolean().has_value() && *root["bool"].boolean());
  CHECK(root["negative"].integer().has_value() && *root["negative"].integer() == -4);
  CHECK(root["positive"].integer().has_value() && *root["positive"].integer() == 30);
  CHECK(root["positive"].whole().has_value() && *root["positive"].whole() == 30);
  CHECK(root["float"].integer().has_value() == false);
  CHECK(root["float"].whole().has_value() && *root["float"].whole() == 30);
  CHECK(root["fraction"].number().has_value() && *root["fraction"].number() == 2.5);
  CHECK(root["fraction"].whole().has_value() == false);
  CHECK(root["text"].string().has_value() && *root["text"].string() == "hello");
  CHECK(root["text"].number().has_value() == false);
  CHECK(root["text"].whole().has_value() == false);

  Doc outside_signed_range = Doc::parse(R"({"value":9.223372036854775808e18})");
  CHECK(!outside_signed_range.root()["value"].whole().has_value());
  CHECK(root["missing"].exists() == false);
  CHECK(root["missing"].is_null() == false);
  CHECK(root["negative"]["wrong"].exists() == false);
  CHECK(root["array"].is_array());
  CHECK(root["array"].size() == 2);
  CHECK(root["array"][0].integer().has_value() && *root["array"][0].integer() == 1);
  CHECK(root["array"][1].string().has_value() && *root["array"][1].string() == "two");
  CHECK(root["object"]["value"].integer().has_value() && *root["object"]["value"].integer() == 7);

  size_t array_count = 0;
  root["array"].each([&](Value) { ++array_count; });
  CHECK(array_count == 2);
  size_t object_count = 0;
  root.each([&](std::string_view key, Value) {
    CHECK(!key.empty());
    ++object_count;
  });
  CHECK(object_count == 9);
  size_t generic_count = 0;
  root.each([&](auto &&...) { ++generic_count; });
  CHECK(generic_count == 9);

  Doc invalid = Doc::parse("{");
  CHECK(!invalid.ok());
  CHECK(!invalid.root().exists());

  const std::string source = "quote: \" line:\n snowman: \xE2\x98\x83";
  Object child;
  child.set("ok", true);
  Array child_array;
  child_array.add(int64_t{3});
  child_array.add(nullptr);

  Object object;
  object.set("string", source)
      .set("literal", "copied literal")
      .set("bool", false)
      .set("plain-int", 5)
      .set("signed", int64_t{-9})
      .set("unsigned", uint64_t{12})
      .set("null", nullptr)
      .set("fixed", 12.345, 3)
      .set("child", std::move(child))
      .set("array", std::move(child_array))
      .set_raw("raw", R"({"x":1})");
  CHECK(object.ok());
  const std::string text = object.text();
  CHECK(text.find("\"string\"") < text.find("\"bool\""));
  CHECK(text.find("\"bool\"") < text.find("\"signed\""));
  CHECK(text.find("\"signed\"") < text.find("\"unsigned\""));
  CHECK(text.find("\"unsigned\"") < text.find("\"null\""));
  CHECK(text.find("\"null\"") < text.find("\"fixed\""));
  Doc written = Doc::parse(text);
  CHECK(written.ok());
  CHECK(written.root()["string"].string().has_value() && *written.root()["string"].string() == source);
  CHECK(written.root()["literal"].string().has_value() && *written.root()["literal"].string() == "copied literal");
  CHECK(written.root()["bool"].boolean().has_value() && !*written.root()["bool"].boolean());
  CHECK(written.root()["plain-int"].integer().has_value() && *written.root()["plain-int"].integer() == 5);
  CHECK(written.root()["signed"].integer().has_value() && *written.root()["signed"].integer() == -9);
  CHECK(written.root()["unsigned"].integer().has_value() && *written.root()["unsigned"].integer() == 12);
  CHECK(written.root()["null"].is_null());
  CHECK(written.root()["fixed"].number().has_value() && *written.root()["fixed"].number() == 12.345);
  CHECK(written.root()["child"]["ok"].boolean().has_value());
  CHECK(written.root()["array"][1].is_null());
  CHECK(written.root()["raw"]["x"].integer().has_value());

  Object raw_number;
  raw_number.set_raw("value", R"({"rttMs":5.881})");
  CHECK(raw_number.ok());
  CHECK(raw_number.text() == R"({"value":{"rttMs":5.881}})");

  Object fixed_number;
  fixed_number.set("rttMs", 5.881, 3);
  Object raw_fixed_number;
  raw_fixed_number.set_raw("value", fixed_number.text());
  CHECK(raw_fixed_number.ok());
  CHECK(raw_fixed_number.text() == R"({"value":{"rttMs":5.881}})");

  Object bad_raw;
  bad_raw.set_raw("broken", "not json");
  CHECK(!bad_raw.ok());
  CHECK(bad_raw.text().empty());

  Object zero_digits;
  zero_digits.set("fixed", 1.5, 0);
  CHECK(!zero_digits.ok());

  Array values;
  values.add(source).add("literal").add(true).add(int64_t{-1}).add(uint64_t{2}).add(nullptr).add(3.14, 2).add(4);
  Object nested;
  nested.set("n", int64_t{1});
  values.add(std::move(nested));
  CHECK(values.ok());
  Doc array_doc = Doc::parse(values.text());
  CHECK(array_doc.ok());
  CHECK(array_doc.root().size() == 9);

  Doc moved = std::move(written);
  CHECK(moved.ok());
  CHECK(moved.root()["string"].string().has_value());
}
