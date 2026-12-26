package events

import (
	"fmt"
	"strings"
)

type TopicFilter struct {
	all      bool
	prefixes []string
}

func ParseTopicFilter(topics []string) (TopicFilter, error) {
	filter := TopicFilter{}
	seen := make(map[string]struct{}, len(topics))

	for _, topic := range topics {
		if topic == "*" {
			filter.all = true

			continue
		}

		if topic == "" || strings.HasSuffix(topic, ".") || strings.HasPrefix(topic, ".") {
			return TopicFilter{}, fmt.Errorf("invalid topic filter %q", topic)
		}

		if _, ok := seen[topic]; ok {
			continue
		}

		seen[topic] = struct{}{}
		filter.prefixes = append(filter.prefixes, topic)
	}

	return filter, nil
}

func (f TopicFilter) Matches(topic string) bool {
	if f.all {
		return true
	}

	for _, prefix := range f.prefixes {
		if topic == prefix || strings.HasPrefix(topic, prefix+".") {
			return true
		}
	}

	return false
}

func (f TopicFilter) Intersect(other TopicFilter) TopicFilter {
	if f.all {
		return other.copy()
	}

	if other.all {
		return f.copy()
	}

	intersection := TopicFilter{prefixes: make([]string, 0, min(len(f.prefixes), len(other.prefixes)))}
	seen := make(map[string]struct{}, len(f.prefixes)*len(other.prefixes))

	for _, requested := range f.prefixes {
		for _, granted := range other.prefixes {
			prefix, overlaps := intersectTopicPrefixes(requested, granted)

			if !overlaps {
				continue
			}

			if _, ok := seen[prefix]; ok {
				continue
			}

			seen[prefix] = struct{}{}
			intersection.prefixes = append(intersection.prefixes, prefix)
		}
	}

	return intersection
}

func (f TopicFilter) Topics() []string {
	if f.all {
		return []string{"*"}
	}

	topics := make([]string, len(f.prefixes))

	copy(topics, f.prefixes)

	return topics
}

func (f TopicFilter) copy() TopicFilter {
	return TopicFilter{all: f.all, prefixes: append([]string(nil), f.prefixes...)}
}

func intersectTopicPrefixes(left, right string) (string, bool) {
	switch {
	case left == right:
		return left, true
	case topicPrefixMatches(left, right):
		return right, true
	case topicPrefixMatches(right, left):
		return left, true
	default:
		return "", false
	}
}

func topicPrefixMatches(prefix, topic string) bool {
	return topic == prefix || strings.HasPrefix(topic, prefix+".")
}

func (requested TopicFilter) IntersectWithDropped(granted TopicFilter) (TopicFilter, []string) {
	effective := requested.Intersect(granted)

	if granted.all {
		return effective, []string{}
	}

	dropped := make([]string, 0)

	for _, prefix := range requested.prefixes {
		if (TopicFilter{prefixes: []string{prefix}}).Intersect(granted).Empty() {
			dropped = append(dropped, prefix)
		}
	}

	return effective, dropped
}

func (f TopicFilter) Empty() bool {
	return !f.all && len(f.prefixes) == 0
}
